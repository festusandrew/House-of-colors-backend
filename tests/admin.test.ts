import FormData from "form-data";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { order, PASSWORD, startStore, type Browser, type Store } from "./helpers.ts";

let store: Store, owner: Browser & { email: string }, shopper: Browser;
beforeAll(async () => { store = await startStore(); owner = await store.staff("owner"); shopper = store.browser(); });
afterAll(() => store.stop());

const product = (changes: object = {}) => ({
  name: "The Test Shirt", subtitle: "For testing", category: "Shirts", fit: "Relaxed", price: 20000, color: "Olive", colorHex: "#556B2F", description: "A shirt.",
  gallery: ["utility"], status: "Live", sizes: ["S", "M"], collections: ["Everyday Essentials"], stock: { S: 2, M: 10 }, ...changes,
});

describe("staff access", () => {
  it("is refused without signing in, on every admin route", async () => {
    const paths = Object.entries((await store.app.inject("/docs/json")).json().paths as Record<string, object>).filter(([path]) => path.startsWith("/api/admin"));
    expect(paths.length).toBeGreaterThan(30);
    const open = [];
    for (const [path, methods] of paths) for (const method of Object.keys(methods)) {
      const url = path.replace("/api", "").replace(/\{\w+\}/g, "x");
      const { statusCode } = await store.browser().send(method.toUpperCase(), url, method === "get" ? undefined : {});
      if (statusCode !== 401) open.push(`${method} ${url}`);
    }
    expect(open.sort()).toEqual(["post /admin/password/forgot", "post /admin/password/set", "post /admin/sign-in", "post /admin/sign-out"]);
  });
  it("follows each role", async () => {
    const [manager, editor, support] = [await store.staff("manager"), await store.staff("editor"), await store.staff("support")];
    const status = async (user: Browser, url: string) => (await user.get(`/admin${url}`)).statusCode;
    expect(await Promise.all(["/overview", "/orders", "/staff"].map((u) => status(manager, u)))).toEqual([200, 200, 403]);
    expect(await Promise.all(["/products", "/orders", "/customers", "/settings", "/discounts"].map((u) => status(editor, u)))).toEqual([200, 403, 403, 403, 403]);
    expect(await Promise.all(["/orders", "/customers", "/products", "/overview"].map((u) => status(support, u)))).toEqual([200, 200, 403, 403]);
    expect((await support.post("/admin/orders/HOC-AAAAAAAA/refund", { amount: 1 })).statusCode).toBe(403);
    expect((await editor.get("/admin/search?q=ada")).json().data.customers).toEqual([]);
  });
  it("does not accept a customer's session", async () => {
    await shopper.post("/account", { firstName: "A", lastName: "B", email: "cust@example.com", password: PASSWORD });
    shopper.cookies.hoc_staff = shopper.cookies.hoc_session!;
    expect((await shopper.get("/admin/me")).statusCode).toBe(401);
    delete shopper.cookies.hoc_staff;
  });
  it("invites, disables and always keeps an owner", async () => {
    const invited = (await owner.post("/admin/staff", { name: "Bola", email: "bola@example.com", role: "support" })).json().data;
    expect(invited.status).toBe("Invited");
    const token = await store.linkFrom("bola@example.com", "invited");
    const bola = store.browser();
    expect((await bola.post("/admin/password/set", { token, password: "short" })).json().fields).toHaveProperty("password");
    expect((await bola.post("/admin/password/set", { token, password: PASSWORD })).statusCode).toBe(200);
    expect((await bola.post("/admin/sign-in", { email: "bola@example.com", password: PASSWORD })).statusCode).toBe(200);
    await owner.patch(`/admin/staff/${invited.id}`, { disabled: true });
    expect((await bola.get("/admin/me")).statusCode).toBe(401);
    expect((await bola.post("/admin/sign-in", { email: "bola@example.com", password: PASSWORD })).statusCode).toBe(401);
    const self = (await owner.get("/admin/staff")).json().data.find((s: any) => s.email === owner.email);
    expect((await owner.patch(`/admin/staff/${self.id}`, { role: "editor" })).statusCode).toBe(409);
    expect((await owner.patch(`/admin/staff/${self.id}`, { disabled: true })).statusCode).toBe(409);
    expect((await owner.get("/admin/audit")).json().data.map((a: any) => a.action)).toContain("changed access");
  });
});

describe("products and collections", () => {
  it("adds, edits and shows a product", async () => {
    const created = (await owner.post("/admin/products", product())).json().data.product;
    expect(created).toMatchObject({ key: "test-shirt", stock: { S: 2, M: 10 }, collections: ["Everyday Essentials"] });
    expect((await owner.post("/admin/products", product())).json().data.product.key).toBe("test-shirt-2");
    const edited = await owner.put("/admin/products/test-shirt", product({ sizes: ["M", "L"], stock: { M: 0, L: 4 }, price: 21000 }));
    expect(edited.json().data.product).toMatchObject({ sizes: ["M", "L"], soldOutSizes: ["M"], price: 21000 });
    expect((await shopper.get("/products?q=test%20shirt")).json().data).toHaveLength(2);
    expect((await owner.del("/admin/products/test-shirt-2")).statusCode).toBe(200);
    expect((await owner.post("/admin/products", product({ price: 0, colorHex: "red" }))).json().fields).toEqual({ price: "Enter a price above zero.", colorHex: "Use a colour like #1142B8." });
    expect((await owner.post("/admin/products", product({ gallery: ["https://evil.example/x.webp"] }))).statusCode).toBe(400);
  });
  it("won't delete a product while someone is ordering it", async () => {
    for (let i = 0; i < 10; i++) {
      const { key } = (await owner.post("/admin/products", product({ name: `Race ${i}`, stock: null }))).json().data.product;
      const [bought, deleted] = await Promise.all([order(store.browser(), [[key, "M", 1]]), owner.del(`/admin/products/${key}`)]);
      expect([bought.statusCode, deleted.statusCode]).not.toEqual([201, 200]);
    }
  });
  it("lets product and collection saves overlap", async () => {
    const collection = { name: "Overlap", tagline: "x", image: "utility", visible: true, products: ["tee", "linen", "test-shirt"] };
    await owner.post("/admin/collections", collection);
    const saves = await Promise.all(Array.from({ length: 16 }, (_, i) => i % 2 ? owner.put("/admin/collections/overlap", collection) : owner.put("/admin/products/test-shirt", product({ collections: ["Overlap"] }))));
    expect(new Set(saves.map((r) => r.statusCode))).toEqual(new Set([200]));
  });
  it("won't overwrite stock that an order changed during editing", async () => {
    await owner.post("/admin/products", product({ name: "Busy Shirt" }));
    await order(shopper, [["busy-shirt", "M", 3]]);
    const save = (expectedStock: object) => owner.put("/admin/products/busy-shirt", product({ name: "Busy Shirt", stock: { S: 2, M: 10 }, expectedStock }));
    const stale = await save({ S: 2, M: 10 });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().message).toContain("M now has 7");
    expect((await save({ S: 2, M: 7 })).statusCode).toBe(200);
    expect((await owner.del("/admin/products/busy-shirt")).json().message).toContain("Archive");
  });
  it("hides a collection's page and keeps its products", async () => {
    const made = (await owner.post("/admin/collections", { name: "Rainy Days", tagline: "For wet weather", image: "utility", visible: true, products: ["tee", "linen"] })).json().data;
    expect(made).toMatchObject({ slug: "rainy-days", products: expect.arrayContaining(["tee", "linen"]) });
    expect((await shopper.get("/products?q=rainy")).json().data).toHaveLength(2);
    await owner.put("/admin/collections/rainy-days", { name: "Rainy Days", tagline: "x", image: "utility", visible: false, products: ["tee"] });
    expect((await shopper.get("/collections/rainy-days")).statusCode).toBe(404);
    expect((await shopper.get("/products/tee")).json().data.product.collections).not.toContain("Rainy Days");
    expect((await owner.del("/admin/collections/rainy-days")).statusCode).toBe(200);
    expect((await shopper.get("/products/tee")).statusCode).toBe(200);
  });
  it("shrinks uploaded photos, drops hidden details and refuses other files", async () => {
    const upload = (content: Buffer, filename: string) => {
      const form = new FormData();
      form.append("file", content, { filename });
      return owner.send("POST", "/admin/media", form.getBuffer(), form.getHeaders());
    };
    const photo = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: "#1142b8" } }).withExif({ IFD0: { Copyright: "SECRET-PLACE" } }).jpeg().toBuffer();
    expect(photo.includes("SECRET-PLACE")).toBe(true);
    const response = await upload(photo, "../../evil.jpg");
    expect(response.statusCode).toBe(201);
    const { url, width, height } = response.json().data;
    expect([width, height]).toEqual([1800, 1200]);
    const file = await store.app.inject(new URL(url).pathname);
    expect(file.headers["content-type"]).toBe("image/webp");
    expect(file.rawPayload.includes("SECRET-PLACE")).toBe(false);
    expect((await upload(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>"), "a.png")).statusCode).toBe(400);
    const saved = await owner.post("/admin/products", product({ name: "Photo Shirt", gallery: [url, "utility"] }));
    expect(saved.json().data.product.gallery).toEqual([url, "utility"]);
  });
});

describe("orders, customers and reports", () => {
  it("follows an order from payment to delivery", async () => {
    await store.setStock("pleat", "S", 5);
    const buyer = store.browser();
    const { id, total } = (await order(buyer, [["pleat", "S", 2]], { email: "flow@example.com" })).json().data.order;
    await store.runJobs();
    await owner.post(`/admin/orders/${id}/paid`);
    for (const status of ["Packed", "On its way", "Delivered"]) expect((await owner.patch(`/admin/orders/${id}`, { status })).json().data.order.status).toBe(status);
    const { order: now } = (await owner.patch(`/admin/orders/${id}`, { note: "Left with a neighbour" })).json().data;
    expect(now).toMatchObject({ note: "Left with a neighbour", total, payments: [{ provider: "manual", status: "paid" }] });
    expect(now.log[0]).toMatchObject({ text: "Note updated", by: "owner" });
    expect((await shopper.post("/orders/track", { number: id, email: "flow@example.com" })).json().data.order).not.toHaveProperty("note");
    await store.runJobs();
    expect(store.outbox.filter((e) => e.to === "flow@example.com").map((e) => e.subject.replace(id, "N"))).toEqual(["Order N received", "Order N confirmed", "Order N is on its way"]);
  });
  it("returns stock on cancelling, once, and takes it again on reopening", async () => {
    await store.setStock("pleat", "L", 5);
    const { id } = (await order(shopper, [["pleat", "L", 5]])).json().data.order;
    const set = (status: string) => owner.patch(`/admin/orders/${id}`, { status });
    await Promise.all([set("Cancelled"), set("Cancelled")]);
    expect(await store.stock("pleat", "L")).toBe(5);
    await set("Received");
    expect(await store.stock("pleat", "L")).toBe(0);
    await set("Cancelled");
    await store.setStock("pleat", "L", 1);
    expect((await set("Received")).json().message).toContain("Only 1 left");
  });
  it("changes several orders and says which could not change", async () => {
    const ids = [];
    for (let i = 0; i < 2; i++) ids.push((await order(shopper, [["tee", "S", 1]])).json().data.order.id);
    await owner.post(`/admin/orders/${ids[0]}/paid`);
    const { changed, failed } = (await owner.post("/admin/orders/status", { numbers: ids, status: "Packed" })).json().data;
    expect(changed).toBe(1);
    expect(failed).toEqual([{ number: ids[1], message: expect.stringContaining("hasn’t been paid") }]);
  });
  it("searches, counts and exports", async () => {
    const list = (await owner.get("/admin/orders?q=flow%40example.com")).json();
    expect(list).toMatchObject({ page: { total: 1 }, counts: { Delivered: 1, Received: 0 } });
    await order(shopper, [["tee", "S", 1]], { email: "csv@example.com", customer: { firstName: "=cmd()", lastName: "X", email: "csv@example.com", phone: "08012345678" } });
    const csv = (await owner.get("/admin/orders.csv")).body;
    expect(csv).toContain(`"'=cmd() X"`);
    expect(csv.trim().split("\r\n")).toHaveLength(1 + (await owner.get("/admin/orders")).json().page.total);
    const customers = (await owner.get("/admin/customers?q=flow")).json();
    expect(customers).toMatchObject({ page: { total: 1 }, data: [{ email: "flow@example.com", orders: 1, place: "Abuja, FCT Abuja" }] });
    expect((await owner.get(`/admin/customers/${customers.data[0].id}`)).json().data.customer.orders).toHaveLength(1);
    expect((await owner.get("/admin/customers.csv")).body).toContain("flow@example.com");
    expect((await owner.get("/admin/search?q=flow")).json().data.customers).toHaveLength(1);
  });
  it("adds up paid sales by day, colour and product", async () => {
    const { current, daily, colors, bestSellers, lowStock, toPack } = (await owner.get("/admin/overview?days=7")).json().data;
    const paid = (await owner.get("/admin/orders?payment=paid&limit=100")).json().data.filter((o: any) => o.status !== "Cancelled");
    const sales = paid.reduce((sum: number, o: any) => sum + o.subtotal, 0);
    expect(current).toMatchObject({ sales, orders: paid.length });
    expect(daily).toHaveLength(7);
    expect(daily.at(-1).sales).toBe(sales);
    expect(colors.reduce((sum: number, c: any) => sum + c.sales, 0)).toBe(sales);
    expect(bestSellers[0]).toHaveProperty("name");
    expect(lowStock).toContainEqual(expect.objectContaining({ key: "pleat", size: "L", stock: 1 }));
    expect(toPack).toBe(paid.filter((o: any) => o.status === "Received").length);
  });
});

describe("stories and settings", () => {
  it("publishes a story when asked", async () => {
    const body = { title: "Colour at Work", kicker: "Styling", summary: "S", image: "utility", alt: "A", secondImage: "cobalt", sections: [{ heading: "One", body: ["Text"] }], productKeys: ["tee"] };
    const { slug } = (await owner.post("/admin/stories", body)).json().data.story;
    expect((await shopper.get(`/stories/${slug}`)).statusCode).toBe(404);
    await owner.put(`/admin/stories/${slug}`, { ...body, published: true });
    expect((await shopper.get(`/stories/${slug}`)).json().data.story.title).toBe("Colour at Work");
  });
  it("changes only the settings that are sent", async () => {
    await owner.patch("/admin/settings", { returnsWindowDays: 30 });
    expect((await shopper.get("/settings")).json().data).toMatchObject({ returnsWindowDays: 30, maxQuantityPerLine: 10 });
    await Promise.all([owner.patch("/admin/settings", { lowStockLimit: 3 }), owner.patch("/admin/settings", { bankDetails: "Test Bank" }), owner.patch("/admin/settings", { returnsWindowDays: 21 })]);
    expect((await owner.get("/admin/settings")).json().data).toMatchObject({ lowStockLimit: 3, bankDetails: "Test Bank", returnsWindowDays: 21 });
  });
});
