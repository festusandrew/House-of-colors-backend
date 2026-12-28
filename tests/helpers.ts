import { eq } from "drizzle-orm";
import type { InjectOptions, LightMyRequestResponse } from "fastify";
import { randomUUID } from "node:crypto";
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
import { codeAt } from "../src/lib/two-step.ts";
import { runDueJobs } from "../src/modules/jobs/runner.ts";
import { createFlutterwave } from "../src/modules/payments/flutterwave.ts";

export const PASSWORD = "correct horse battery";
const KEY = "FLWSECK_TEST-fake";
const HASH = "a-secret-hash-for-tests";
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

/** The code an authenticator app would show, now or some 30 second steps later. */
export const appCode = (secret: string, later = 0) => {
  const bits = [...secret].map((c) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("");
  return codeAt(Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2))), Math.floor(Date.now() / 30_000) + later);
};
/** Adds an authenticator app for someone who has given their password, which finishes signing them in. */
export async function setUpApp(user: Browser) {
  const { secret } = (await user.post("/admin/two-step/setup")).json().data as { secret: string };
  const response = await user.post("/admin/two-step/enable", { code: appCode(secret) });
  if (response.statusCode !== 200) throw new Error(response.body);
  return { secret, recoveryCodes: response.json().data.recoveryCodes as string[] };
}

type Charge = { id: number; tx_ref: string; flw_ref: string; amount: number; currency: string; status: string };
type FakeRefund = { id: number; transaction: number; flw_ref: string; amount_refunded: number; status: string; comment: string | null; meta: string; created_at: string };

/** Behaves like Flutterwave's v3 API, as described in its public documentation. */
async function fakeFlutterwave() {
  const state = {
    charges: [] as Charge[], refunds: [] as FakeRefund[], requests: [] as { path: string; body: any }[],
    down: false,
    /** Sends refunds, but loses the answer, like a connection that drops. */
    loseRefundAnswers: false,
    /** A finished attempt to pay on a page we opened. */
    attempt(reference: string, over: Partial<Charge> = {}) {
      const page = state.requests.findLast((r) => r.path === "/payments" && r.body.tx_ref === reference)!.body;
      const id = 5_000_000 + state.charges.length;
      const charge = { id, tx_ref: reference, flw_ref: `FLW-${id}`, amount: page.amount, currency: "NGN", status: "successful", ...over };
      state.charges.push(charge);
      return charge;
    },
    addRefund(charge: Charge, over: Partial<FakeRefund> = {}) {
      const refund = { id: 90_000 + state.refunds.length, transaction: charge.id, flw_ref: charge.flw_ref, amount_refunded: charge.amount, status: "completed", comment: null, meta: "{}", created_at: new Date().toISOString(), ...over };
      state.refunds.push(refund);
      return refund;
    },
  };
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => { text += String(chunk); });
    request.on("end", () => {
      const body = text ? JSON.parse(text) : null;
      const { pathname: path, searchParams: query } = new URL(request.url!, "http://x");
      const reply = (status: number, payload: unknown) => {
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(JSON.stringify(payload));
      };
      const ok = (data: unknown) => reply(200, { status: "success", message: "ok", data });
      const no = (status: number, message: string) => reply(status, { status: "error", message, data: null });
      state.requests.push({ path, body });
      if (state.down) return no(500, "Application error. Please contact support");
      if (request.headers.authorization !== `Bearer ${KEY}`) return no(401, "Authorization required");
      if (path === "/payments") return ok({ link: `https://checkout.flutterwave.test/${body.tx_ref}` });
      if (path === "/transactions/verify_by_reference") {
        const charge = state.charges.findLast((c) => c.tx_ref === query.get("tx_ref"));
        return charge ? ok(charge) : no(400, "No transaction was found for this id");
      }
      if (path === "/transactions") return ok(state.charges.filter((c) => c.tx_ref === query.get("tx_ref") && c.status === query.get("status")));
      if (path === "/refunds") return ok(state.refunds.filter((r) => r.flw_ref === query.get("flw_ref")));
      const [, id, action] = /^\/transactions\/(\d+)\/(verify|refund)$/.exec(path) ?? [];
      const charge = state.charges.find((c) => String(c.id) === id);
      if (!charge) return no(400, "No transaction was found for this id");
      if (action === "verify") return ok(charge);
      // It has no protection against being asked twice.
      const refund = state.addRefund(charge, { comment: body.comments });
      return state.loseRefundAnswers ? request.socket.destroy() : ok(refund);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { state, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((done) => server.close(done)) };
}

export async function startStore(options: { payments?: boolean; websiteKey?: string; env?: Record<string, string> } = {}) {
  const admin = new pg.Client(inject("postgres"));
  await admin.connect();
  const name = `t_${randomUUID().replaceAll("-", "")}`;
  // Copying the template fails while another file is copying it, so take turns.
  await admin.query("select pg_advisory_lock(1)");
  await admin.query(`create database ${name} template template`);
  await admin.query("select pg_advisory_unlock(1)");
  await admin.end();

  const config = loadConfig({ NODE_ENV: "test", DATABASE_URL: inject("postgres").replace(/postgres$/, name), MEDIA_DIR: await mkdtemp(join(tmpdir(), "hoc-media-")), DB_POOL_MAX: "20", WEBSITE_KEY: options.websiteKey, ...options.env });
  const outbox: Email[] = [];
  const flutterwave = await fakeFlutterwave();
  const ctx = createContext(config, {
    log: pino({ level: process.env.TEST_LOG ?? "silent" }),
    mailer: { send: async (email) => { outbox.push(email); } },
    payments: options.payments ? createFlutterwave({ secretKey: KEY, secretHash: HASH, baseUrl: flutterwave.url }) : null,
  });
  const app = await buildApp(ctx);

  const store = {
    ctx, app, outbox, flutterwave: flutterwave.state, browser: () => browser(app), runJobs: () => runDueJobs(ctx),
    stop: async () => { await app.close(); await flutterwave.close(); await ctx.close(); },
    async staff(role: Role = "owner") {
      const email = `${role}-${randomUUID().slice(0, 8)}@example.com`;
      await ctx.db.insert(staff).values({ email, name: role, role, passwordHash: await hashPassword(PASSWORD) });
      const user = browser(app);
      const response = await user.post("/admin/sign-in", { email, password: PASSWORD });
      if (response.statusCode !== 200) throw new Error(response.body);
      return Object.assign(user, { email, ...(await setUpApp(user)) });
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
    webhook(payload: object, hash = HASH) {
      return app.inject({ method: "POST", url: "/api/webhooks/flutterwave", payload: JSON.stringify(payload), headers: { "content-type": "application/json", "verif-hash": hash } });
    },
  };
  return store;
}
export type Store = Awaited<ReturnType<typeof startStore>>;

export const bag = (lines: [key: string, size: string, quantity: number][], extra: object = {}) => ({
  lines: lines.map(([key, size, quantity]) => ({ key, size, quantity })), state: "FCT Abuja", delivery: "standard", ...extra,
});

/** Prices a bag, then orders it at that price, as the website would. */
export async function order(user: Browser, lines: [string, string, number][], extra: Record<string, unknown> = {}) {
  const { email = "ada@example.com", ...rest } = extra;
  const body = bag(lines, rest);
  const quote = (await user.post("/checkout/quote", { ...body, email })).json().data;
  return user.post("/orders", {
    payment: "transfer", ...body, expectedTotal: quote.total, idempotencyKey: randomUUID(),
    customer: { firstName: "Ada", lastName: "Obi", email, phone: "0801 234 5678" }, address: { line1: "1 Aminu Kano Crescent", city: "Abuja" }, ...rest,
  });
}
