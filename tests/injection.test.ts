import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { order, PASSWORD, startStore, type Browser, type Store } from "./helpers.ts";

let store: Store, owner: Browser & { email: string };
beforeAll(async () => { store = await startStore(); owner = await store.staff("owner"); await order(store.browser(), [["tee", "M", 1]]); });
afterAll(() => store.stop());

const attacks = [
  "'", "' OR '1'='1", "' OR 1=1--", "\"; DROP TABLE orders; --", "'); DELETE FROM staff; --", "%' UNION SELECT email, password_hash FROM staff --",
  "1; SELECT pg_sleep(5)--", "\\'; DROP TABLE products; --", "$1", "${1+1}", "{{7*7}}", "%", "_", "../../etc/passwd", "<script>alert(1)</script>",
];
/** Every table and how many rows it has, apart from those that record visits. */
async function contents() {
  const { rows } = await store.ctx.db.execute<{ name: string; count: number }>(sql`select table_name as name, (xpath('/row/n/text()', query_to_xml('select count(*) as n from ' || quote_ident(table_name), false, true, '')))[1]::text::int as count from information_schema.tables where table_schema = 'public' order by 1`);
  return Object.fromEntries(rows.filter((r) => !["audit_log", "sessions", "sign_in_failures", "jobs"].includes(r.name)).map((r) => [r.name, r.count]));
}

type Documented = { parameters?: { name: string; in: string }[] };
describe("hostile text", () => {
  it("does nothing in any address or search, even for an owner", async () => {
    const before = await contents();
    expect(before.orders).toBe(1);
    const paths = Object.entries((await store.app.inject("/docs/json")).json().paths as Record<string, Record<string, Documented>>);
    const failed: string[] = [];
    let tried = 0;
    for (const [path, methods] of paths) for (const [method, { parameters = [] }] of Object.entries(methods)) {
      // Signing out, or being limited, would hide what comes after.
      if (path.endsWith("/sign-out")) continue;
      for (const parameter of parameters) for (const attack of parameter.in === "query" && method !== "get" ? [] : attacks) {
        const value = encodeURIComponent(attack);
        const url = path.replace(/\{(\w+)\}/g, (_, name) => (name === parameter.name ? value : "x")) + (parameter.in === "query" ? `?${parameter.name}=${value}` : "");
        const response = await store.app.inject({ method: method.toUpperCase() as "GET", url, cookies: owner.cookies, remoteAddress: `10.9.${(tried >> 8) & 255}.${tried & 255}`, ...(method === "get" || method === "delete" ? {} : { payload: {} }) });
        tried++;
        if (response.statusCode >= 500 || response.statusCode === 401 || response.statusCode === 429) failed.push(`${response.statusCode} ${method} ${url}`);
      }
    }
    expect(failed).toEqual([]);
    expect(tried).toBeGreaterThan(500);
    expect(await contents()).toEqual(before);
  });
  it("finds nothing extra when searching", async () => {
    for (const attack of attacks.slice(1, 7)) {
      const q = encodeURIComponent(attack);
      expect((await owner.get(`/products?q=${q}`)).json().data).toEqual([]);
      expect((await owner.get(`/admin/orders?q=${q}`)).json().data).toEqual([]);
      expect((await owner.get(`/admin/customers?q=${q}`)).json().data).toEqual([]);
    }
  });
  it("signs nobody in, and looks up nobody else's order", async () => {
    for (const attack of attacks) {
      for (const [url, body] of [
        ["/admin/sign-in", { email: attack, password: PASSWORD }], ["/admin/sign-in", { email: owner.email, password: attack }], ["/account/sign-in", { email: attack, password: attack }],
        ["/orders/track", { number: attack, email: "ada@example.com" }], ["/orders/track", { number: "HOC-AAAAAAAA", email: attack }],
      ] as const) expect([400, 401, 404]).toContain((await store.browser().post(url, body)).statusCode);
      // Objects in place of text, a trick against other kinds of database.
      expect((await store.browser().post("/admin/sign-in", { email: { $ne: null }, password: { $ne: null } })).statusCode).toBe(400);
      await store.ctx.db.execute(sql`delete from sign_in_failures`);
    }
  });
  it("is kept as plain text where someone may type anything", async () => {
    for (const attack of attacks) {
      const email = `a-${randomUUID().slice(0, 8)}@example.com`;
      expect((await store.browser().post("/contact", { name: attack, email, message: attack })).statusCode).toBe(201);
      expect((await owner.get("/admin/messages")).json().data[0]).toMatchObject({ name: attack, message: attack, email });
      const placed = await order(store.browser(), [["tee", "M", 1]], { email, address: { line1: attack, city: attack } });
      expect(placed.statusCode).toBe(201);
      expect(placed.json().data.order.address).toMatchObject({ line1: attack, city: attack });
    }
  });
});
