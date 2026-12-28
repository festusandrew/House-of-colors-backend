import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TIME_ZONE } from "../src/lib/dates.ts";
import { nigerianStates } from "../src/lib/schemas.ts";
import { bag, order, startStore, type Browser, type Store } from "./helpers.ts";

let store: Store, owner: Browser;
beforeAll(async () => { store = await startStore(); owner = await store.staff("owner"); });
afterAll(() => store.stop());

/** A whole day, counted from today in Nigeria. */
const day = (offset = 0) => new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(new Date(Date.now() + offset * 86_400_000));
const banner = (changes: object = {}) => ({ placement: "home", title: "New season", starts: day(), ...changes });
const add = async (changes: object = {}) => {
  const response = await owner.post("/admin/banners", banner(changes));
  expect(response.statusCode, response.body).toBe(201);
  return response.json().data;
};
const discount = async (changes: object = {}) => {
  const response = await owner.post("/admin/discounts", { kind: "code", name: "ABUJA10", type: "percent", value: 10, scope: "all", starts: day(), ...changes });
  expect(response.statusCode, response.body).toBe(201);
  return response.json().data;
};
const live = async () => (await store.browser().get("/banners")).json().data as any[];
const isLive = async (id: string) => (await live()).some((b) => b.id === id);
const staffView = async (id: string) => (await owner.get("/admin/banners")).json().data.find((b: any) => b.id === id);

describe("banners", () => {
  it("shows a banner to shoppers, without anything only staff should see", async () => {
    const { id } = await add({ text: "Fresh colours", button: "Shop", link: "/shop?new=1", tone: "cobalt", image: "street" });
    const response = await store.browser().get("/banners");
    expect(response.headers["cache-control"]).toContain("max-age=30");
    expect(response.json().data.find((b: any) => b.id === id)).toEqual({
      id, placement: "home", layout: "words", tone: "cobalt", title: "New season", text: "Fresh colours", button: "Shop", link: "/shop?new=1", image: "street", imageSize: null, code: null,
    });
  });
  it("follows its dates, and can be paused, changed and deleted", async () => {
    const { id } = await add({ ends: day() });
    expect(await isLive(id)).toBe(true);
    for (const [dates, status] of [[{ starts: day(1) }, "Scheduled"], [{ starts: day(-3), ends: day(-1) }, "Ended"]] as const) {
      expect((await owner.put(`/admin/banners/${id}`, banner(dates))).json().data.status).toBe(status);
      expect(await isLive(id)).toBe(false);
    }
    expect((await owner.put(`/admin/banners/${id}`, banner({ title: "Changed" }))).json().data).toMatchObject({ title: "Changed", status: "Active", ends: "" });
    expect((await owner.patch(`/admin/banners/${id}`, { paused: true })).json().data.status).toBe("Paused");
    expect(await isLive(id)).toBe(false);
    await owner.patch(`/admin/banners/${id}`, { paused: false });
    expect(await isLive(id)).toBe(true);
    expect((await owner.del(`/admin/banners/${id}`)).statusCode).toBe(200);
    expect(await isLive(id)).toBe(false);
    expect((await owner.del(`/admin/banners/${id}`)).statusCode).toBe(404);
    expect((await owner.put(`/admin/banners/${id}`, banner())).statusCode).toBe(404);
  });
  it("hides itself when its discount stops working, and says why", async () => {
    const code = await discount({ limit: 1 });
    const { id } = await add({ placement: "bar", discountId: code.id });
    expect((await live()).find((b) => b.id === id).code).toBe("ABUJA10");
    const change = (changes: object) => owner.put(`/admin/discounts/${code.id}`, { ...code, ...changes });
    for (const [changes, reason] of [[{ paused: true }, "is paused"], [{ starts: day(2) }, "hasn’t started"], [{ starts: day(-2), ends: day(-1) }, "has ended"]] as const) {
      expect((await change(changes)).statusCode).toBe(200);
      expect(await isLive(id)).toBe(false);
      expect(await staffView(id)).toMatchObject({ status: "Hidden", reason: `ABUJA10 ${reason}` });
    }
    await change({});
    expect(await isLive(id)).toBe(true);
    expect((await order(store.browser(), [["tee", "M", 1]], { code: "ABUJA10" })).statusCode).toBe(201);
    expect(await isLive(id)).toBe(false);
    expect((await staffView(id)).reason).toBe("ABUJA10 has been used up");
  });
  it("gives no code for a sale, and keeps a discount that a banner shows", async () => {
    const sale = await discount({ kind: "sale", name: "Rainy season sale" });
    const { id } = await add({ discountId: sale.id, title: "Rain or shine" });
    expect((await live()).find((b) => b.id === id).code).toBeNull();
    const refused = await owner.del(`/admin/discounts/${sale.id}`);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().message).toContain("Rain or shine");
    await owner.del(`/admin/banners/${id}`);
    expect((await owner.del(`/admin/discounts/${sale.id}`)).statusCode).toBe(200);
  });
  it("refuses links that could run code or lead somewhere unexpected", async () => {
    for (const link of ["javascript:alert(1)", "//evil.example", "/\\evil.example", "http://example.com", "data:text/html,x", "shop", "/a b", " javascript:alert(1)"]) {
      expect((await owner.post("/admin/banners", banner({ link }))).json().fields, link).toHaveProperty("link");
    }
    for (const link of ["", "/", "/shop?color=Cobalt#top", "https://example.com/x"]) expect((await owner.post("/admin/banners", banner({ link }))).statusCode, link).toBe(201);
  });
  it("checks the rest of the form", async () => {
    const fields = async (changes: object) => Object.keys((await owner.post("/admin/banners", banner(changes))).json().fields ?? {});
    expect(await fields({ title: " " })).toEqual(["title"]);
    expect(await fields({ layout: "picture" })).toEqual(["image"]);
    expect(await fields({ ends: day(-1) })).toEqual(["ends"]);
    expect(await fields({ placement: "footer" })).toEqual(["placement"]);
    expect((await owner.post("/admin/banners", banner({ image: "https://evil.example/x.webp" }))).statusCode).toBe(400);
    expect((await owner.post("/admin/banners", banner({ discountId: "00000000-0000-4000-8000-000000000000" }))).json().fields).toHaveProperty("discountId");
    expect(await add({ placement: "bar", layout: "picture", image: "street" })).toMatchObject({ layout: "words", image: null });
  });
  it("is for the people who run discounts", async () => {
    for (const [role, status] of [["manager", 200], ["editor", 403], ["support", 403]] as const) expect((await (await store.staff(role)).get("/admin/banners")).statusCode).toBe(status);
  });
});

describe("delivery from Abuja", () => {
  it("reaches every state, with a local rate only for Abuja", async () => {
    const user = store.browser();
    const { states } = (await user.get("/settings")).json().data;
    expect(states).toEqual(nigerianStates);
    expect(new Set(states).size).toBe(37);
    const fees = await Promise.all((states as string[]).map(async (state) => [state, (await user.post("/checkout/quote", bag([["tee", "M", 1]], { state }))).json().data.delivery.fee]));
    expect(fees.filter(([, fee]) => fee === 3500).map(([state]) => state)).toEqual(["FCT Abuja"]);
    expect(fees.filter(([, fee]) => fee === 6000)).toHaveLength(36);
  });
});
