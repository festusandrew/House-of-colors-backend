import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { subscribers } from "../src/db/schema.ts";
import { createLogger } from "../src/lib/log.ts";
import { startStore, type Browser, type Store } from "./helpers.ts";

let store: Store, user: Browser;
beforeAll(async () => { store = await startStore(); user = store.browser(); });
afterAll(() => store.stop());
const keys = async (query: string) => (await user.get(`/products${query}`)).json().data.map((p: any) => p.key);

describe("products", () => {
  it("returns the whole starting catalogue in the website's shape", async () => {
    const response = await user.get("/products");
    expect(response.headers["cache-control"]).toContain("public");
    expect(response.json().page.total).toBe(6);
    expect(response.json().data[0]).toMatchObject({ key: "utility", sizes: expect.arrayContaining(["M"]), gallery: expect.any(Array), collections: expect.any(Array), salePrice: null });
    expect(response.json().data[0]).not.toHaveProperty("status");
  });
  it("filters, searches and sorts", async () => {
    const all = (await user.get("/products")).json().data;
    const expected = (test: (p: any) => boolean) => all.filter(test).map((p: any) => p.key).sort();
    expect((await keys("?category=Shirts")).sort()).toEqual(expected((p) => p.category === "Shirts"));
    expect((await keys("?price=under-40&price=over-60")).sort()).toEqual(expected((p) => p.price < 40000 || p.price > 60000));
    expect((await keys("?new=1")).sort()).toEqual(expected((p) => p.isNew));
    expect((await keys("?collection=everyday-essentials")).sort()).toEqual(expected((p) => p.collections.includes("Everyday Essentials")));
    expect(await keys("?q=linen%20shirts")).toContain("linen");
    expect(await keys("?q=%25")).toEqual([]);
    const prices = (await user.get("/products?sort=price-asc")).json().data.map((p: any) => p.price);
    expect(prices).toEqual([...prices].sort((a, b) => a - b));
  });
  it("finds several by key, and leaves out ones that are not on sale", async () => {
    expect((await keys("?keys=linen,tee,nope")).sort()).toEqual(["linen", "tee"]);
    expect(await keys("?keys=Not%20a%20key")).toEqual([]);
    const { page } = (await user.get("/products?keys=linen,tee&limit=1")).json();
    expect(page.total).toBe(2);
  });
  it("pages without repeating or missing any", async () => {
    const pages = [...(await keys("?limit=4&sort=price-desc")), ...(await keys("?limit=4&page=2&sort=price-desc"))];
    expect(new Set(pages).size).toBe(6);
  });
  it("shows one product with others like it", async () => {
    const { product, related } = (await user.get("/products/linen")).json().data;
    expect(product.key).toBe("linen");
    expect(related).toHaveLength(5);
    expect((await user.get("/products/nope")).statusCode).toBe(404);
  });
  it("lists facets, collections, stories and settings", async () => {
    expect((await user.get("/products/facets")).json().data.sizes.map((s: any) => s.name)).toEqual(["XS", "S", "M", "L", "XL"]);
    expect((await user.get("/collections")).json().data).toHaveLength(4);
    expect((await user.get("/collections/in-full-color")).json().data.products.length).toBeGreaterThan(0);
    expect((await user.get("/stories")).json().data.map((s: any) => s.slug)).toEqual(["an-eye-for-color", "made-to-mix", "good-on-repeat"]);
    expect((await user.get("/stories/made-to-mix")).json().data.story.sections).toHaveLength(3);
    const settings = (await user.get("/settings")).json().data;
    expect(settings).toMatchObject({ returnsWindowDays: 14, payments: ["transfer"], delivery: { express: { abuja: { fee: 6500 } } } });
    expect(settings).not.toHaveProperty("bankDetails");
  });
});

describe("newsletter and contact", () => {
  it("only counts a subscriber once they confirm, and lets them leave", async () => {
    const admin = await store.staff();
    await user.post("/newsletter", { email: "Reader@Example.com" });
    const list = async () => (await admin.get("/admin/subscribers.csv")).body;
    expect(await list()).not.toContain("reader@example.com");
    const token = await store.linkFrom("reader@example.com", "Confirm");
    expect((await user.post("/newsletter/confirm", { token })).statusCode).toBe(200);
    expect(await list()).toContain("reader@example.com");
    await user.post("/newsletter/unsubscribe", { token });
    expect(await list()).not.toContain("reader@example.com");
  });
  it("keeps contact messages and explains mistakes field by field", async () => {
    const bad = await user.post("/contact", { name: "", email: "nope", message: "Hi" });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().fields).toEqual({ name: "Enter your name.", email: "Enter an email like name@example.com." });
    expect((await user.post("/contact", { name: "Ada", email: "ada@example.com", orderId: "", message: "Hello" })).statusCode).toBe(201);
    const support = await store.staff("support");
    expect((await support.get("/admin/messages?open=true")).json().data[0]).toMatchObject({ name: "Ada", message: "Hello" });
  });
});

describe("colour requests", () => {
  const ask = (body: object, key = "tee") => store.browser().post(`/products/${key}/color-requests`, { email: "a@example.com", ...body });
  it("counts each person once per colour, and lets staff work through them", async () => {
    const support = await store.staff("support");
    expect((await ask({ color: "Wine Red", size: "M", note: "For a wedding" })).statusCode).toBe(201);
    await ask({ color: "wine red ", size: "L" });
    await ask({ color: "Wine red", email: "b@example.com" });
    await ask({ color: "Cobalt" }, "linen");
    const open = async () => (await support.get("/admin/color-requests?open=true")).json();
    expect((await open()).page.total).toBe(3);
    expect((await support.get("/admin/color-requests/demand")).json().data[0]).toMatchObject({ key: "tee", count: 2 });
    const mine = (await support.get("/admin/color-requests?q=wine")).json().data.find((r: any) => r.email === "a@example.com");
    expect(mine).toMatchObject({ product: "The Studio Tee", size: "L", note: "" });
    await support.patch(`/admin/color-requests/${mine.id}`, { handled: true });
    expect((await open()).page.total).toBe(2);
    // Asking again after it was dealt with puts it back on the list.
    await ask({ color: "Wine Red" });
    expect((await open()).page.total).toBe(3);
    const editor = await store.staff("editor");
    expect((await editor.get("/admin/color-requests")).statusCode).toBe(403);
    expect((await editor.get("/admin/color-requests/demand")).body).not.toContain("@");
  });
  it("explains requests that make no sense", async () => {
    expect((await ask({ color: "ink navy" })).json().message).toContain("already comes in Ink Navy");
    expect((await ask({ color: "Red", size: "XXL" })).json().fields).toHaveProperty("size");
    expect((await ask({ color: "", email: "x" })).json().fields).toEqual({ color: "Choose a colour.", email: "Enter an email like name@example.com." });
    expect((await ask({ color: "Red" }, "nope")).statusCode).toBe(404);
  });
});

describe("the service itself", () => {
  it("reports health, and refuses changes from other websites", async () => {
    expect((await store.app.inject("/ready")).json()).toEqual({ ok: true });
    const contact = { name: "A", email: "a@example.com", message: "x" };
    expect((await user.send("POST", "/contact", contact, { origin: "https://evil.example" })).statusCode).toBe(403);
    expect((await user.send("POST", "/contact", contact, { origin: "http://localhost:3000" })).statusCode).toBe(201);
  });
  it("lets only the website read answers with cookies", async () => {
    const from = async (origin: string) => (await user.send("GET", "/account", undefined, { origin })).headers["access-control-allow-origin"];
    expect(await from("http://localhost:3000")).toBe("http://localhost:3000");
    expect(await from("https://evil.example")).toBeUndefined();
  });
  it("answers odd input with an explanation, never a crash", async () => {
    for (const url of ["/products?q=%00", "/products?category=%00", "/products?maxPrice=99999999999", "/products?minPrice=x"]) expect((await user.get(url)).statusCode, url).toBe(400);
    expect((await user.post("/payments/confirm", { reference: "a\u0000b" })).statusCode).toBe(400);
    const admin = await store.staff();
    expect((await admin.get("/admin/orders?from=0000-01-01")).statusCode).toBe(400);
  });
  it("keeps personal details out of the logs when a query fails", async () => {
    let written = "";
    const log = createLogger("error", { write: (line: string) => { written += line; } });
    const failure = await store.ctx.db.insert(subscribers).values({ email: "private@example.com", token: "not-a-uuid" }).then(() => null, (error: unknown) => error);
    expect(String(failure)).toContain("private@example.com");
    log.child({ reqId: 1 }).error({ err: failure }, "Request failed");
    expect(written).toContain("invalid input syntax");
    expect(written).not.toContain("private@example.com");
  });
  it("limits repeated requests, and documents every route", async () => {
    const pushy = store.browser();
    const statuses = [];
    for (let i = 0; i < 7; i++) statuses.push((await pushy.post("/newsletter", { email: "x@example.com" })).statusCode);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429, 429]);
    const docs = (await store.app.inject("/docs/json")).json();
    expect(Object.keys(docs.paths).length).toBeGreaterThan(50);
  });
});
