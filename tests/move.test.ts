import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { mediaFiles, jobs, staff } from "../src/db/schema.ts";
import { direct } from "../src/db/client.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { moveDatabase } from "../src/db/move.ts";
import { startJobs } from "../src/modules/jobs/runner.ts";
import { minutesFromNow } from "../src/lib/dates.ts";
import { order, startStore, type Store } from "./helpers.ts";

let old: Store;
beforeAll(async () => {
  old = await startStore();
  await old.staff("owner");
  expect((await order(old.browser(), [["tee", "M", 2]], { email: "o'brien@example.com", address: { line1: "12 \"Àṣẹ\" Close\\", city: "{Abuja}, NULL" } })).statusCode).toBe(201);
  await old.ctx.db.insert(mediaFiles).values({ path: "media/x.webp", body: Buffer.from([0, 255, 92, 39, 10, 128]) });
});
afterAll(() => old.stop());

/** Runs a query on a database, by address. */
const ask = async (url: string, text: string) => { const c = new pg.Client(url); await c.connect(); try { return (await c.query(text)).rows; } finally { await c.end(); } };
async function emptyDatabase() {
  const name = `m_${randomUUID().replaceAll("-", "")}`;
  await ask(inject("postgres"), `create database ${name}`);
  const url = inject("postgres").replace(/postgres$/, name);
  await runMigrations(url);
  return url;
}

describe("moving to another database", () => {
  it("brings everything across exactly, once, and holds the old one still meanwhile", async () => {
    const from = old.ctx.config.DATABASE_URL, to = await emptyDatabase();
    const moved = await moveDatabase(from, to);
    expect(moved!.counts).toMatchObject({ orders: 1, staff: 1, media_files: 1 });
    expect(moved!.counts.products).toBeGreaterThan(5);
    for (const table of ["orders", "order_lines", "order_events", "media_files", "staff", "variants"]) {
      const all = `select t::text as row from ${table} t order by 1`;
      expect(await ask(to, all)).toEqual(await ask(from, all));
    }
    // Reading still works, but a change would be left behind.
    expect((await old.browser().get("/products")).statusCode).toBe(200);
    await expect(ask(from, "set lock_timeout = '200ms'; update staff set name = 'late'")).rejects.toThrow(/lock timeout/);
    await moved!.release();
    // New rows don't reuse a number.
    const events = "select nextval('order_events_id_seq')::int > (select max(id) from order_events) as ok";
    expect(await ask(to, events)).toEqual([{ ok: true }]);
    // Starting again neither copies twice nor needs the old one.
    expect(await moveDatabase("postgres://nobody@127.0.0.1:1/gone", to)).toBeNull();
  });
  it("keeps nothing if it can't finish", async () => {
    const to = await emptyDatabase();
    await ask(to, "alter table orders add constraint no_orders check (false)");
    await expect(moveDatabase(old.ctx.config.DATABASE_URL, to)).rejects.toThrow(/no_orders/);
    expect(await ask(to, "select count(*)::int as n from products")).toEqual([{ n: 0 }]);
    // The old database is free again.
    await old.ctx.db.update(staff).set({ name: "Still working" });
  });
});

describe("Neon's address", () => {
  it("skips the pooler and checks the certificate", () => {
    expect(direct(" postgresql://u:p-pooler@ep-a-1-pooler.c-2.eu-central-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require\n"))
      .toBe("postgresql://u:p-pooler@ep-a-1.c-2.eu-central-1.aws.neon.tech/neondb?sslmode=verify-full&channel_binding=require");
    expect(direct("postgres://a:b@dpg-pooler.example.com/x")).toBe("postgres://a:b@dpg-pooler.example.com/x");
  });
});

describe("a database that sleeps", () => {
  it("is left alone until something is due or someone visits", async () => {
    const store = await startStore();
    const later = new Date(Date.now() + 2_000);
    const left = async () => (await store.ctx.db.select().from(jobs)).length;
    const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
    let lastUsed = 0;
    await store.ctx.db.insert(jobs).values({ kind: "newsletter-confirm", payload: { email: "a@example.com" }, runAt: later });
    const stop = startJobs(store.ctx, { lastUsed: () => lastUsed, afterMs: 60_000 });
    await wait(1_000);
    expect(await left()).toBe(1);
    await expect.poll(left, { timeout: 6_000 }).toBe(0);
    // Added behind its back, so only a visit makes it look.
    await wait(3_000);
    await store.ctx.db.insert(jobs).values({ kind: "newsletter-confirm", payload: { email: "b@example.com" }, runAt: minutesFromNow(-1) });
    await wait(4_000);
    expect(await left()).toBe(1);
    lastUsed = Date.now();
    await expect.poll(left, { timeout: 5_000 }).toBe(0);
    await stop();
    await store.stop();
  }, 30_000);
});
