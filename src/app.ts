import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import serveStatic from "@fastify/static";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { sql } from "drizzle-orm";
import Fastify from "fastify";
import { hasZodFastifySchemaValidationErrors, jsonSchemaTransform, serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import type { Context } from "./context.ts";
import { AppError, duplicateOf, notFound } from "./lib/errors.ts";
import type { Permission } from "./lib/permissions.ts";
import { visitorIp } from "./lib/visitor.ts";
import { accountRoutes } from "./modules/accounts/routes.ts";
import { adminRoutes } from "./modules/admin/index.ts";
import { catalogRoutes } from "./modules/catalog/routes.ts";
import { contentRoutes } from "./modules/content/routes.ts";
import { orderRoutes } from "./modules/orders/routes.ts";

declare module "fastify" {
  interface FastifyContextConfig {
    /** What a staff member needs to use an admin route. "any" is any signed-in staff, "none" is public. */
    permission?: Permission | "any" | "none";
    /** For staff who have given their password but not yet a code. Every other admin route refuses them. */
    beforeSecondStep?: boolean;
    /** Skips the check that a request comes from our own website. Only for signed webhooks. */
    fromAnywhere?: boolean;
  }
}

/** Postgres cannot store this character, and nobody types it. */
const badText = () => new AppError(400, "invalid", "That contains a character we can’t use.");

export async function buildApp(ctx: Context) {
  const { config } = ctx;
  const app = Fastify({ loggerInstance: ctx.log, trustProxy: config.TRUST_PROXY ?? false, bodyLimit: 512 * 1024 });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  // The website labels every request as JSON, including ones with nothing to send, such as signing out.
  const parseJson = app.getDefaultJsonParser("error", "error");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    if (body === "") done(null, undefined);
    else if ((body as string).includes("\\u0000")) done(badText());
    else void parseJson(request, body as string, done);
  });

  const origins = new Set([config.SITE_URL, ...config.CORS_ORIGINS]);
  await app.register(helmet, { crossOriginResourcePolicy: { policy: "cross-origin" }, contentSecurityPolicy: config.NODE_ENV === "production" });
  await app.register(cors, { origin: [...origins], credentials: true, methods: ["GET", "POST", "PUT", "PATCH", "DELETE"], maxAge: 600 });
  await app.register(cookie);
  await app.register(rateLimit, {
    max: 300, timeWindow: "1 minute",
    keyGenerator: (request) => visitorIp(config, request),
    errorResponseBuilder: () => new AppError(429, "too_many_requests", "Too many requests. Wait a minute and try again."),
  });
  await app.register(multipart, { limits: { files: 1, fileSize: 20 * 1024 * 1024, fields: 0 } });

  // A page on another site must not be able to act with someone's cookies.
  app.addHook("onRequest", async (request) => {
    if (request.url.includes("%00")) throw badText();
    if (["GET", "HEAD", "OPTIONS"].includes(request.method) || request.routeOptions.config.fromAnywhere) return;
    const { origin } = request.headers;
    if (origin && !origins.has(origin)) throw new AppError(403, "wrong_origin", "This request came from a website that isn’t allowed.");
  });
  app.addHook("onSend", async (_request, reply) => { if (!reply.hasHeader("Cache-Control")) reply.header("Cache-Control", "no-store"); });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      if (error.status >= 500) request.log.error({ err: error }, "Request failed");
      return reply.code(error.status).send({ message: error.message, code: error.code, ...(error.fields ? { fields: error.fields } : {}) });
    }
    if (hasZodFastifySchemaValidationErrors(error)) {
      const fields: Record<string, string> = {};
      for (const issue of error.validation) fields[issue.instancePath.replace(/^\//, "").replaceAll("/", ".") || "form"] ??= issue.message ?? "Check this.";
      return reply.code(400).send({ message: Object.values(fields)[0], code: "invalid", fields });
    }
    if (duplicateOf(error)) return reply.code(409).send({ message: "Something with that name already exists.", code: "conflict" });
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    if (status < 500) return reply.code(status).send({ message: (error as Error).message, code: "bad_request" });
    request.log.error({ err: error }, "Request failed");
    return reply.code(500).send({ message: "Something went wrong on our side. Please try again.", code: "server_error" });
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ message: "There’s nothing at this address.", code: "not_found" }));

  if (config.NODE_ENV !== "production") {
    await app.register(swagger, { openapi: { info: { title: "House of Colors API", version: "1" } }, transform: jsonSchemaTransform });
    await app.register(swaggerUi, { routePrefix: "/docs" });
  }
  if (ctx.storage.read) {
    app.get("/media/:name", { config: { rateLimit: false }, schema: { params: z.object({ name: z.string().regex(/^[0-9a-f-]{36}\.webp$/) }) } }, async (request, reply) => {
      const photo = await ctx.storage.read!(`media/${(request.params as { name: string }).name}`);
      if (!photo) throw notFound("Photo");
      return reply.type("image/webp").header("Cache-Control", "public, max-age=31536000, immutable").send(photo);
    });
  } else if (!config.S3_BUCKET) {
    const root = resolve(config.MEDIA_DIR);
    await mkdir(root, { recursive: true });
    await app.register(serveStatic, { root, prefix: "/media/", index: false, immutable: true, maxAge: "1y" });
  }

  // For load balancers: "health" is this process, "ready" also needs the database.
  app.get("/health", { config: { rateLimit: false }, logLevel: "warn" }, async () => ({ ok: true }));
  app.get("/ready", { config: { rateLimit: false }, logLevel: "warn" }, async (_request, reply) => {
    try { await ctx.db.execute(sql`select 1`); return { ok: true }; } catch { return reply.code(503).send({ ok: false }); }
  });

  await app.register(async (api) => {
    await api.register(catalogRoutes(ctx));
    await api.register(accountRoutes(ctx));
    await api.register(orderRoutes(ctx));
    await api.register(contentRoutes(ctx));
    await api.register(adminRoutes(ctx), { prefix: "/admin" });
  }, { prefix: "/api" });
  return app;
}
