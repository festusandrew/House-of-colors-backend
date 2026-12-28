import { and, desc, eq, ilike, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Context } from "../../context.ts";
import { colorRequests, messages, products, stories, subscribers } from "../../db/schema.ts";
import { csvRow } from "../../lib/csv.ts";
import { today } from "../../lib/dates.ts";
import { AppError, notFound } from "../../lib/errors.ts";
import { canEmail } from "../../lib/mailer.ts";
import { email, escapeLike, naira, optionalText, pageInfo, paging, slug, text } from "../../lib/schemas.ts";
import { listStories, saveStory } from "../content/service.ts";
import { changeSettings, getSettings } from "../settings/service.ts";
import { audit } from "./audit.ts";

const access = { config: { permission: "content" as const } };
const inbox = { config: { permission: "messages" as const } };
const store = { config: { permission: "settings" as const } };
const bySlug = z.object({ slug });

const storyBody = z.object({
  title: text("Enter a title.", 120), kicker: text("Enter a label.", 60), summary: text("Enter a summary.", 300),
  image: text("Choose a photo.", 500), alt: text("Describe the photo.", 300), secondImage: text("Choose a second photo.", 500), secondAlt: optionalText(300),
  sections: z.array(z.object({ heading: optionalText(160), body: z.array(z.string().trim().min(1).max(5000)).min(1, "Write something in this section.").max(40) })).min(1, "Add at least one section.").max(30),
  productKeys: z.array(slug).max(24).default([]), published: z.boolean().default(false),
});
const place = z.object({ fee: naira, time: text("Enter a delivery time.", 60) });
const option = z.object({ label: text("Enter a name.", 40), abuja: place, nationwide: place });
const settingsBody = z.object({
  supportEmail: email.nullable(), orderEmails: z.array(email).max(5, "Use 5 addresses or fewer."), returnsWindowDays: z.number().int().min(0).max(365), maxQuantityPerLine: z.number().int().min(1).max(100),
  lowStockLimit: z.number().int().min(0).max(10_000), bankDetails: z.string().trim().max(500).nullable(), delivery: z.object({ standard: option, express: option }),
}).partial();

export const adminContentRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  const tags = ["Admin: content"];
  app.get("/stories", { ...access, schema: { tags, summary: "All stories, including drafts" } }, async () => ({ data: await listStories(ctx) }));
  app.get("/stories/:slug", { ...access, schema: { tags, summary: "One story", params: bySlug } }, async ({ params }) => {
    const [story] = await listStories(ctx, params);
    if (!story) throw notFound("Story");
    return { data: { story } };
  });
  app.post("/stories", { ...access, schema: { tags, summary: "Add a story", body: storyBody } }, async (request, reply) => {
    const story = await ctx.db.transaction(async (tx) => {
      const saved = await saveStory(ctx, tx, null, request.body);
      await audit(tx, request.staff, "added story", saved.slug);
      return saved;
    });
    return reply.code(201).send({ data: { story } });
  });
  app.put("/stories/:slug", { ...access, schema: { tags, summary: "Save a story", params: bySlug, body: storyBody } }, async (request) => ({
    data: { story: await ctx.db.transaction(async (tx) => {
      const saved = await saveStory(ctx, tx, request.params.slug, request.body);
      await audit(tx, request.staff, "changed story", saved.slug);
      return saved;
    }) },
  }));
  app.delete("/stories/:slug", { ...access, schema: { tags, summary: "Delete a story", params: bySlug } }, async (request) => {
    await ctx.db.transaction(async (tx) => {
      const rows = await tx.delete(stories).where(eq(stories.slug, request.params.slug)).returning({ id: stories.id });
      if (!rows.length) throw notFound("Story");
      await audit(tx, request.staff, "deleted story", request.params.slug);
    });
    return { data: null };
  });

  app.get("/messages", { ...inbox, schema: { tags, summary: "Messages from the contact form", querystring: z.object({ ...paging, open: z.enum(["true", "false"]).optional() }) } }, async ({ query: { page, limit, open } }) => {
    const where = open === "true" ? isNull(messages.handledAt) : open === "false" ? isNotNull(messages.handledAt) : undefined;
    const [rows, total] = await Promise.all([ctx.db.select().from(messages).where(where).orderBy(desc(messages.createdAt)).limit(limit).offset((page - 1) * limit), ctx.db.$count(messages, where)]);
    return { data: rows, page: pageInfo(page, limit, total) };
  });
  app.patch("/messages/:id", { ...inbox, schema: { tags, summary: "Mark a message as handled", params: z.object({ id: z.uuid() }), body: z.object({ handled: z.boolean() }) } }, async ({ params, body }) => {
    const [row] = await ctx.db.update(messages).set({ handledAt: body.handled ? new Date() : null }).where(eq(messages.id, params.id)).returning();
    if (!row) throw notFound("Message");
    return { data: row };
  });
  // ---- Colour requests
  const request = { id: colorRequests.id, key: products.key, product: products.name, image: sql<string>`${products.gallery}[1]`, color: colorRequests.color, size: colorRequests.size, email: colorRequests.email, note: colorRequests.note, handledAt: colorRequests.handledAt, createdAt: colorRequests.createdAt };
  app.get("/color-requests", { ...inbox, schema: { tags, summary: "Requests for products in other colours, newest first", querystring: z.object({ ...paging, open: z.enum(["true", "false"]).optional(), q: z.string().trim().max(100).optional() }) } }, async ({ query: { page, limit, open, q } }) => {
    const like = `%${escapeLike(q ?? "")}%`;
    const where = and(
      open === "true" ? isNull(colorRequests.handledAt) : open === "false" ? isNotNull(colorRequests.handledAt) : undefined,
      q ? or(ilike(products.name, like), ilike(colorRequests.color, like), ilike(colorRequests.email, like), ilike(colorRequests.note, like)) : undefined,
    );
    const from = () => ctx.db.select(request).from(colorRequests).innerJoin(products, eq(products.id, colorRequests.productId)).where(where);
    const [rows, total] = await Promise.all([from().orderBy(desc(colorRequests.createdAt), colorRequests.id).limit(limit).offset((page - 1) * limit), ctx.db.$count(from().as("found"))]);
    return { data: rows.map((r) => ({ ...r, image: ctx.storage.url(r.image) })), page: pageInfo(page, limit, total) };
  });
  // No personal details here, so every role can see what people want.
  app.get("/color-requests/demand", { config: { permission: "any" }, schema: { tags, summary: "Most wanted colours, from open requests" } }, async () => {
    const count = sql<number>`count(*)::int`;
    const rows = await ctx.db.select({ key: products.key, product: products.name, image: sql<string>`${products.gallery}[1]`, color: sql<string>`min(${colorRequests.color})`, count })
      .from(colorRequests).innerJoin(products, eq(products.id, colorRequests.productId)).where(isNull(colorRequests.handledAt))
      .groupBy(products.id, colorRequests.colorKey).orderBy(desc(count), products.name).limit(20);
    return { data: rows.map((r) => ({ ...r, image: ctx.storage.url(r.image) })) };
  });
  app.patch("/color-requests/:id", { ...inbox, schema: { tags, summary: "Mark a colour request as done", params: z.object({ id: z.uuid() }), body: z.object({ handled: z.boolean() }) } }, async ({ params, body }) => {
    const [row] = await ctx.db.update(colorRequests).set({ handledAt: body.handled ? new Date() : null }).where(eq(colorRequests.id, params.id)).returning();
    if (!row) throw notFound("Request");
    return { data: row };
  });

  app.get("/subscribers.csv", { ...access, schema: { tags, summary: "Download confirmed newsletter subscribers" } }, async (request, reply) => {
    await audit(ctx.db, request.staff, "exported", "subscribers");
    const rows = await ctx.db.select().from(subscribers).where(isNotNull(subscribers.confirmedAt)).orderBy(subscribers.email);
    const body = "\uFEFF" + csvRow(["Email", "Confirmed", "Unsubscribe link"]) + rows.map((s) => csvRow([s.email, s.confirmedAt!.toISOString(), `${ctx.config.SITE_URL}/newsletter/unsubscribe#token=${s.token}`])).join("");
    return reply.header("Content-Type", "text/csv; charset=utf-8").header("Content-Disposition", `attachment; filename="subscribers-${today()}.csv"`).send(body);
  });

  app.get("/settings", { ...store, schema: { tags: ["Admin: settings"], summary: "Store settings" } }, async () => ({ data: await getSettings(ctx.db) }));
  app.post("/settings/test-email", { config: { permission: "settings", rateLimit: { max: 5, timeWindow: "1 minute" } }, schema: { tags: ["Admin: settings"], summary: "Send yourself an email, to check that emails work" } }, async ({ staff }) => {
    if (!canEmail(ctx.config)) throw new AppError(409, "no_email_service", "No email service is connected yet, so nothing can be sent.");
    await ctx.mailer.send({ to: staff.email, subject: "Emails from your store work", text: `Hi ${staff.name},\n\nThis is the test you asked for. Emails from House of Colors are working.` }).catch((error: unknown) => {
      ctx.log.error({ err: error }, "The test email failed");
      throw new AppError(502, "email_failed", `The email service refused it. It said: ${(error as Error).message}`);
    });
    return { data: { to: staff.email } };
  });
  app.patch("/settings", { ...store, schema: { tags: ["Admin: settings"], summary: "Change settings. Anything left out stays the same.", body: settingsBody } }, async (request) => ({
    data: await ctx.db.transaction(async (tx) => {
      const changes = Object.fromEntries(Object.entries(request.body).filter(([, v]) => v !== undefined));
      const next = await changeSettings(tx, changes);
      await audit(tx, request.staff, "changed settings", Object.keys(changes).join(", "), changes);
      return next;
    }),
  }));
};
