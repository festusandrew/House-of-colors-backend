import { eq } from "drizzle-orm";
import type { InjectOptions, LightMyRequestResponse } from "fastify";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { pino } from "pino";
import { inject } from "vitest";
import { buildApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { createContext } from "../src/context-factory.ts";
import { products, staff, variants } from "../src/db/schema.ts";
import { hashPassword } from "../src/lib/crypto.ts";
import type { Email } from "../src/lib/mailer.ts";
import type { Role } from "../src/lib/permissions.ts";
import { runDueJobs } from "../src/modules/jobs/runner.ts";
import { createPaystack } from "../src/modules/payments/paystack.ts";

export const PASSWORD = "correct horse battery";
const KEY = "sk_test_fake";
let visitor = 0;

/** A browser: keeps cookies, and has its own address so request limits do not mix between tests. */
export function browser(app: Awaited<ReturnType<typeof buildApp>>) {
  const cookies: Record<string, string> = {};
  const remoteAddress = `10.1.${Math.floor(++visitor / 250)}.${(visitor % 250) + 1}`;
  const send = async (method: InjectOptions["method"], url: string, payload?: unknown, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> => {
    const response = await app.inject({ method: method!, url: `/api${url}`, remoteAddress, cookies, headers, ...(payload === undefined ? {} : { payload: payload as object }) });
    for (const c of response.cookies) { if (c.value) cookies[c.name] = c.value; else delete cookies[c.name]; }
    return response;
  };
  return {
    cookies, send,
    get: (url: string) => send("GET", url), post: (url: string, body: unknown = {}) => send("POST", url, body),
    put: (url: string, body: unknown = {}) => send("PUT", url, body), patch: (url: string, body: unknown = {}) => send("PATCH", url, body), del: (url: string) => send("DELETE", url),
  };
}
export type Browser = ReturnType<typeof browser>;

/** Behaves like Paystack's API, as described in its public OpenAPI files. */
async function fakePaystack() {
  const state = { charges: new Map<string, { amount: number; status: string }>(), refunds: [] as { transaction: string; reference: string; status: string }[], down: false, requests: [] as { path: string; body: any }[] };
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => { text += String(chunk); });
    request.on("end", () => {
      const body = text ? JSON.parse(text) : null;
      const reply = (status: number, payload: unknown) => { response.writeHead(status, { "Content-Type": "application/json" }); response.end(JSON.stringify(payload)); };
      state.requests.push({ path: request.url!, body });
      if (state.down) return reply(500, { status: false, message: "Down" });
      if (request.headers.authorization !== `Bearer ${KEY}`) return reply(401, { status: false, message: "Invalid key" });
      if (request.url === "/transaction/initialize") {
        state.charges.set(body.reference, { amount: body.amount, status: "abandoned" });
        return reply(200, { status: true, message: "ok", data: { authorization_url: `https://checkout.paystack.test/${body.reference}`, access_code: "x", reference: body.reference } });
      }
      if (request.url === "/refund") {
        if (state.refunds.some((r) => r.reference === body.reference)) return reply(409, { status: false, message: "Exists" });
        state.refunds.push({ ...body, status: "pending" });
        return reply(200, { status: true, message: "ok", data: { status: "pending" } });
      }
      if (request.url!.startsWith("/refund?reference=")) return reply(200, { status: true, message: "ok", data: state.refunds.filter((r) => request.url!.endsWith(r.reference)) });
      const reference = decodeURIComponent(request.url!.replace("/transaction/verify/", ""));
      const charge = state.charges.get(reference);
      return charge ? reply(200, { status: true, message: "ok", data: { ...charge, reference, currency: "NGN" } }) : reply(400, { status: false, message: "Transaction reference not found." });
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { state, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((done) => server.close(done)) };
}

export async function startStore(options: { paystack?: boolean } = {}) {
  const admin = new pg.Client(inject("postgres"));
  await admin.connect();
  const name = `t_${randomUUID().replaceAll("-", "")}`;
  // Copying the template fails while another file is copying it, so take turns.
  await admin.query("select pg_advisory_lock(1)");
  await admin.query(`create database ${name} template template`);
  await admin.query("select pg_advisory_unlock(1)");
  await admin.end();

  const config = loadConfig({ NODE_ENV: "test", DATABASE_URL: inject("postgres").replace(/postgres$/, name), MEDIA_DIR: await mkdtemp(join(tmpdir(), "hoc-media-")), DB_POOL_MAX: "20" });
  const outbox: Email[] = [];
  const paystack = await fakePaystack();
  const ctx = createContext(config, {
    log: pino({ level: process.env.TEST_LOG ?? "silent" }),
    mailer: { send: async (email) => { outbox.push(email); } },
    payments: options.paystack ? createPaystack({ secretKey: KEY, baseUrl: paystack.url }) : null,
  });
  const app = await buildApp(ctx);

  const store = {
    ctx, app, outbox, paystack: paystack.state, browser: () => browser(app), runJobs: () => runDueJobs(ctx),
    stop: async () => { await app.close(); await paystack.close(); await ctx.close(); },
    async staff(role: Role = "owner") {
      const email = `${role}-${randomUUID().slice(0, 8)}@example.com`;
      await ctx.db.insert(staff).values({ email, name: role, role, passwordHash: await hashPassword(PASSWORD) });
      const user = browser(app);
      const response = await user.post("/admin/sign-in", { email, password: PASSWORD });
      if (response.statusCode !== 200) throw new Error(response.body);
      return Object.assign(user, { email });
    },
    async setStock(key: string, size: string, stock: number | null) {
      await ctx.db.update(variants).set({ stock }).where(eq(variants.id, (await store.variant(key, size)).id));
    },
    async variant(key: string, size: string) {
      const rows = await ctx.db.select({ v: variants }).from(variants).innerJoin(products, eq(products.id, variants.productId)).where(eq(products.key, key));
      return rows.map((r) => r.v).find((v) => v.size === size)!;
    },
    stock: async (key: string, size: string) => (await store.variant(key, size)).stock,
    /** Takes the emailed link's token, after running the job that sends it. */
    async linkFrom(to: string, subject: string) {
      await store.runJobs();
      const email = outbox.findLast((e) => e.to === to && e.subject.includes(subject));
      return /#token=(\S+)/.exec(email?.text ?? "")?.[1] ?? null;
    },
    webhook(event: string, data: Record<string, unknown>, key = KEY) {
      const payload = JSON.stringify({ event, data });
      return app.inject({ method: "POST", url: "/api/webhooks/paystack", payload, headers: { "content-type": "application/json", "x-paystack-signature": createHmac("sha512", key).update(payload).digest("hex") } });
    },
  };
  return store;
}
export type Store = Awaited<ReturnType<typeof startStore>>;

export const bag = (lines: [key: string, size: string, quantity: number][], extra: object = {}) => ({
  lines: lines.map(([key, size, quantity]) => ({ key, size, quantity })), state: "Lagos", delivery: "standard", ...extra,
});

/** Prices a bag, then orders it at that price, as the website would. */
export async function order(user: Browser, lines: [string, string, number][], extra: Record<string, unknown> = {}) {
  const { email = "ada@example.com", ...rest } = extra;
  const body = bag(lines, rest);
  const quote = (await user.post("/checkout/quote", { ...body, email })).json().data;
  return user.post("/orders", {
    payment: "transfer", ...body, expectedTotal: quote.total, idempotencyKey: randomUUID(),
    customer: { firstName: "Ada", lastName: "Obi", email, phone: "0801 234 5678" }, address: { line1: "1 Marina", city: "Lagos" }, ...rest,
  });
}
