import { eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { discounts, orders } from "../src/db/schema.ts";
import { today } from "../src/lib/dates.ts";
import { bag, order, startStore, type Browser, type Store } from "./helpers.ts";

let store: Store, user: Browser, admin: Browser;
beforeAll(async () => { store = await startStore(); admin = await store.staff("manager"); });
beforeEach(() => { user = store.browser(); });
afterAll(() => store.stop());

const discount = (changes: object) => admin.post("/admin/discounts", { kind: "code", name: `C${randomUUID().slice(0, 8)}`, type: "percent", value: 10, scope: "all", starts: today(), ...changes });
const priceOf = async (key: string) => (await user.get(`/products/${key}`)).json().data.product;

describe("placing an order", () => {
  it("works out every price itself and reduces stock", async () => {
    await store.setStock("tee", "M", 5);
    const { price } = await priceOf("tee");
    const response = await order(user, [["tee", "M", 2]]);
    expect(response.statusCode).toBe(201);
    const { order: placed, payment } = response.json().data;
    expect(placed).toMatchObject({ status: "Received", paymentStatus: "pending", subtotal: price * 2, total: price * 2 + 3500, delivery: { fee: 3500 }, customer: { email: "ada@example.com" } });
    expect(placed.id).toMatch(/^HOC-[A-Z0-9]{8}$/);
    expect(payment).toMatchObject({ kind: "bank-transfer", details: null });
    expect(await store.stock("tee", "M")).toBe(3);
  });
  it("charges nationwide delivery outside Lagos", async () => expect((await user.post("/checkout/quote", bag([["tee", "S", 1]], { state: "Kano", delivery: "express" }))).json().data.delivery.fee).toBe(11000));

  it("refuses a total the shopper did not see", async () => {
    const response = await order(user, [["tee", "S", 1]], { expectedTotal: 1 });
    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe("total_changed");
  });
  it("makes one order when the same request is sent several times at once", async () => {
    await store.setStock("midi", "S", 10);
    const { price } = await priceOf("midi");
    const body = { ...bag([["midi", "S", 1]]), payment: "transfer", expectedTotal: price + 3500, idempotencyKey: randomUUID(), customer: { firstName: "A", lastName: "B", email: "twice@example.com", phone: "08012345678" }, address: { line1: "1 St", city: "Lagos" } };
    const responses = await Promise.all(Array.from({ length: 5 }, () => user.post("/orders", body)));
    expect(new Set(responses.map((r) => r.json().data?.order.id)).size).toBe(1);
    expect(await store.stock("midi", "S")).toBe(9);
    expect((await user.post("/orders", { ...body, state: "Kano" })).statusCode).toBe(409);
  });
  it("never sells the same item twice when many people order at once", async () => {
    await store.setStock("column", "M", 3);
    await store.setStock("pleat", "M", 100);
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      // Half list the items the other way round, which would deadlock without a fixed lock order.
      order(store.browser(), i % 2 ? [["column", "M", 1], ["pleat", "M", 1]] : [["pleat", "M", 1], ["column", "M", 1]], { email: `race${i}@example.com` })));
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(3);
    expect(results.filter((r) => r.statusCode === 409)).toHaveLength(9);
    expect(await store.stock("column", "M")).toBe(0);
    expect(await store.stock("pleat", "M")).toBe(97);
  });
  it("answers a double click on the last item with the order, not an error", async () => {
    const { price } = await priceOf("midi");
    for (let round = 0; round < 5; round++) {
      await store.setStock("midi", "L", 1);
      const buyer = store.browser();
      const body = { ...bag([["midi", "L", 1]]), payment: "transfer", expectedTotal: price + 3500, idempotencyKey: randomUUID(), customer: { firstName: "A", lastName: "B", email: "last@example.com", phone: "08012345678" }, address: { line1: "1 St", city: "Lagos" } };
      const results = await Promise.all([1, 2, 3].map(() => buyer.post("/orders", body)));
      expect(results.map((r) => r.statusCode)).toEqual([201, 201, 201]);
      expect(new Set(results.map((r) => r.json().data.order.id)).size).toBe(1);
    }
  });
  it("adds up repeated lines, so limits cannot be dodged", async () => {
    await store.setStock("linen", "L", 3);
    const quote = (await user.post("/checkout/quote", bag([["linen", "L", 2], ["linen", "L", 2]]))).json().data;
    expect(quote).toMatchObject({ ready: false, lines: [{ quantity: 4, problem: "Only 3 left of NAME in L.".replace("NAME", quote.lines[0].name) }] });
    await store.setStock("linen", "L", null);
    expect((await user.post("/checkout/quote", bag([["linen", "L", 11]]))).json().data.lines[0].problem).toContain("up to 10");
  });
  it("refuses drafts, made-up sizes, card payment without a provider, and bad details", async () => {
    await admin.post("/admin/products/status", { keys: ["linen"], status: "Draft" });
    expect((await user.get("/products/linen")).statusCode).toBe(404);
    expect((await order(user, [["linen", "M", 1]])).statusCode).toBe(409);
    await admin.post("/admin/products/status", { keys: ["linen"], status: "Live" });
    expect((await order(user, [["linen", "XXL", 1]])).statusCode).toBe(409);
    expect((await order(user, [["linen", "M", 1]], { payment: "card" })).json().message).toContain("bank transfer");
    expect((await user.post("/checkout/quote", bag([["linen", "M", 1]], { state: "Atlantis" }))).json().fields).toEqual({ state: "Choose a state." });
  });
});

describe("tracking", () => {
  it("needs both the number and the email", async () => {
    const { id } = (await order(user, [["tee", "L", 1]], { email: "track@example.com" })).json().data.order;
    expect((await user.post("/orders/track", { number: id.toLowerCase(), email: "Track@example.com" })).json().data.order.id).toBe(id);
    expect((await user.post("/orders/track", { number: id, email: "other@example.com" })).statusCode).toBe(404);
  });
});

describe("discounts", () => {
  it("lowers prices everywhere during a sale, and picks the lowest", async () => {
    const { price } = await priceOf("utility");
    const small = (await discount({ kind: "sale", name: "Ten off", value: 10 })).json().data;
    const big = (await discount({ kind: "sale", name: "Shirt sale", value: 25, scope: "products", targets: ["utility"] })).json().data;
    const sale = Math.round(price * 0.75);
    expect((await priceOf("utility")).salePrice).toBe(sale);
    expect((await user.get("/products?sort=price-asc&limit=100")).json().data.map((p: any) => p.salePrice)).toEqual((await user.get("/products?limit=100")).json().data.map((p: any) => p.salePrice).sort((a: number, b: number) => a - b));
    const placed = (await order(user, [["utility", "M", 1]])).json().data.order;
    expect(placed.lines[0]).toMatchObject({ price: sale, fullPrice: price });
    for (const { id } of [small, big]) await admin.patch(`/admin/discounts/${id}`, { paused: true });
    expect((await priceOf("utility")).salePrice).toBeNull();
  });
  it("never gives a product away because its price dropped below the sale", async () => {
    const { id } = (await discount({ kind: "sale", name: "Big", type: "amount", value: 20000 })).json().data;
    expect((await priceOf("tee")).salePrice).toBe((await priceOf("tee")).price - 20000);
    await store.ctx.db.execute(sql`update products set price = 15000 where key = 'linen'`);
    expect((await priceOf("linen")).salePrice).toBeNull();
    await admin.patch(`/admin/discounts/${id}`, { paused: true });
  });
  it("applies a code and counts it", async () => {
    const { name, id } = (await discount({ value: 10 })).json().data;
    const { price } = await priceOf("tee");
    const placed = (await order(user, [["tee", "S", 1]], { code: name.toLowerCase() })).json().data.order;
    expect(placed).toMatchObject({ discount: { code: name, amount: Math.round(price / 10) }, total: price - Math.round(price / 10) + 3500 });
    expect((await admin.get("/admin/discounts")).json().data.find((d: any) => d.id === id).uses).toBe(1);
    expect((await admin.del(`/admin/discounts/${id}`)).statusCode).toBe(409);
  });
  it("keeps to the total limit when many people use a code at once", async () => {
    const { name, id } = (await discount({ limit: 2 })).json().data;
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => order(store.browser(), [["tee", "XL", 1]], { code: name, email: `limit${i}@example.com` })));
    expect(results.filter((r) => r.statusCode === 201 && r.json().data.order.discount)).toHaveLength(2);
    const [row] = await store.ctx.db.select().from(discounts).where(eq(discounts.id, id));
    expect(row!.uses).toBe(2);
  });
  it("allows one use per customer, and gives it back if the order is cancelled", async () => {
    const { name } = (await discount({ oncePerCustomer: true })).json().data;
    const first = (await order(user, [["tee", "XL", 1]], { code: name, email: "once@example.com" })).json().data.order;
    const again = () => user.post("/checkout/quote", bag([["tee", "XL", 1]], { code: name, email: "once@example.com" }));
    expect((await again()).json().data.code.problem).toContain("already used");
    await admin.patch(`/admin/orders/${first.id}`, { status: "Cancelled" });
    expect((await again()).json().data.code.problem).toBeNull();
  });
  it("keeps to a code's limits when a cancelled order is reopened", async () => {
    const { name } = (await discount({ limit: 1 })).json().data;
    const buy = async (email: string) => (await order(user, [["tee", "XL", 1]], { code: name, email })).json().data.order.id;
    const first = await buy("r1@example.com");
    await admin.patch(`/admin/orders/${first}`, { status: "Cancelled" });
    await buy("r2@example.com");
    expect((await admin.patch(`/admin/orders/${first}`, { status: "Received" })).json().message).toContain("used up");
  });
  it("does not reveal scheduled codes, and explains impossible discounts", async () => {
    const { name } = (await discount({ starts: "2099-01-01" })).json().data;
    const problem = async (code: string) => (await user.post("/checkout/quote", bag([["tee", "M", 1]], { code }))).json().data.code.problem;
    expect(await problem(name)).toBe(await problem("MADE-UP"));
    expect((await discount({ value: 101 })).json().fields).toHaveProperty("value");
    expect((await discount({ kind: "sale", name: "Too much", type: "amount", value: 9_000_000 })).json().message).toContain("Enter less than");
    expect((await discount({ scope: "products", targets: ["ghost"] })).statusCode).toBe(400);
  });
  it("confirms an order that costs nothing without asking for payment", async () => {
    const free = (await discount({ value: 100 })).json().data.name;
    await admin.patch("/admin/settings", { delivery: { standard: { label: "Standard", lagos: { fee: 0, time: "Soon" }, nationwide: { fee: 0, time: "Soon" } }, express: { label: "Express", lagos: { fee: 0, time: "Soon" }, nationwide: { fee: 0, time: "Soon" } } } });
    const { order: placed, payment } = (await order(user, [["tee", "S", 1]], { code: free })).json().data;
    expect(placed).toMatchObject({ total: 0, paymentStatus: "paid" });
    expect(payment).toBeNull();
    const [row] = await store.ctx.db.select().from(orders).where(eq(orders.number, placed.id));
    expect(row!.paidAt).not.toBeNull();
  });
});
