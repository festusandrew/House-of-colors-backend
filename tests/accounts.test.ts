import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessions, signInFailures } from "../src/db/schema.ts";
import { order, PASSWORD, startStore, type Store } from "./helpers.ts";

let store: Store;
beforeAll(async () => { store = await startStore(); });
afterAll(() => store.stop());
const join = async (email: string) => {
  const user = store.browser();
  const response = await user.post("/account", { firstName: "Ada", lastName: "Obi", email, password: PASSWORD });
  return Object.assign(user, { response });
};

describe("customer accounts", () => {
  it("sign up, sign out and sign in", async () => {
    const user = await join("Ada@Example.com");
    expect(user.response.statusCode).toBe(201);
    const cookie = user.response.cookies.find((c) => c.name === "hoc_session")!;
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: "Lax", path: "/api" });
    expect((await user.get("/account")).json().data).toMatchObject({ email: "ada@example.com", emailVerified: false });
    const stolen = user.cookies.hoc_session!;
    // The website sends this header even when there is no body.
    expect((await user.send("POST", "/account/sign-out", undefined, { "content-type": "application/json" })).statusCode).toBe(200);
    expect((await user.get("/account")).json().data).toBeNull();
    user.cookies.hoc_session = stolen;
    expect((await user.get("/account")).json().data).toBeNull();
    expect((await user.post("/account/sign-in", { email: "ada@example.com", password: "wrong" })).statusCode).toBe(401);
    expect((await user.post("/account/sign-in", { email: "ADA@example.com", password: PASSWORD })).statusCode).toBe(200);
    expect((await join("ada@example.com")).response.statusCode).toBe(409);
    expect((await store.ctx.db.select().from(sessions)).some((s) => s.tokenHash.toString("base64url") === user.cookies.hoc_session)).toBe(false);
  });
  it("gives the same answer for a wrong password and an unknown email, and slows guessing", async () => {
    await join("guess@example.com");
    const user = store.browser();
    const attempt = (email: string) => user.post("/account/sign-in", { email, password: "nope-nope" });
    expect((await attempt("guess@example.com")).body).toBe((await attempt("nobody@example.com")).body);
    for (let i = 0; i < 7; i++) await attempt("guess@example.com");
    expect((await attempt("guess@example.com")).statusCode).toBe(429);
    // Someone guessing elsewhere does not lock the real owner out.
    expect((await store.browser().post("/account/sign-in", { email: "guess@example.com", password: PASSWORD })).statusCode).toBe(200);
    expect(await store.ctx.db.$count(signInFailures)).toBeGreaterThan(0);
  });
  it("resets a password once, and signs out everywhere", async () => {
    const user = await join("reset@example.com");
    const other = store.browser();
    const known = await other.post("/account/password/forgot", { email: "reset@example.com" });
    expect((await other.post("/account/password/forgot", { email: "ghost@example.com" })).body).toBe(known.body);
    const token = await store.linkFrom("reset@example.com", "Reset");
    expect(store.outbox.some((e) => e.to === "ghost@example.com")).toBe(false);
    expect((await other.post("/account/password/reset", { token, password: "a new password" })).statusCode).toBe(200);
    expect((await other.post("/account/password/reset", { token, password: "another one!" })).statusCode).toBe(400);
    expect((await user.get("/account")).json().data).toBeNull();
    expect((await other.post("/account/sign-in", { email: "reset@example.com", password: "a new password" })).statusCode).toBe(200);
  });
  it("lifts the sign-in limit after a reset", async () => {
    await join("locked@example.com");
    const user = store.browser();
    for (let i = 0; i < 8; i++) await user.post("/account/sign-in", { email: "locked@example.com", password: "wrong" });
    const elsewhere = store.browser();
    await elsewhere.post("/account/password/forgot", { email: "locked@example.com" });
    await elsewhere.post("/account/password/reset", { token: await store.linkFrom("locked@example.com", "Reset"), password: "a new password" });
    expect((await user.post("/account/sign-in", { email: "locked@example.com", password: "a new password" })).statusCode).toBe(200);
  });
  it("saves favourites and profile changes", async () => {
    const user = await join("fav@example.com");
    await user.put("/account/favourites/tee");
    await user.put("/account/favourites/tee");
    expect((await user.get("/account/favourites")).json().data.map((p: any) => p.key)).toEqual(["tee"]);
    await user.del("/account/favourites/tee");
    expect((await user.get("/account/favourites")).json().data).toEqual([]);
    expect((await user.patch("/account", { firstName: "Bee", lastName: "Obi", phone: "123" })).json().fields).toHaveProperty("phone");
    expect((await store.browser().get("/account/favourites")).statusCode).toBe(401);
  });
});

describe("orders and accounts", () => {
  it("shows guest orders only after the email address is confirmed", async () => {
    await order(store.browser(), [["tee", "M", 1]], { email: "guest@example.com" });
    const stranger = await join("guest@example.com");
    expect((await stranger.get("/account")).json().data.phone).toBe("");
    const count = async () => (await stranger.get("/account/orders")).json().page.total;
    expect(await count()).toBe(0);
    await order(stranger, [["tee", "M", 1]], { email: "guest@example.com" });
    expect(await count()).toBe(1);
    const token = await store.linkFrom("guest@example.com", "Confirm");
    // Following the link without being signed in to that account confirms nothing.
    expect((await store.browser().post("/account/verify", { token })).statusCode).toBe(401);
    expect(await count()).toBe(1);
    expect((await stranger.post("/account/verify", { token })).statusCode).toBe(200);
    expect(await count()).toBe(2);
  });
  it("never lets a guest checkout change someone's account", async () => {
    const owner = await join("mine@example.com");
    await order(store.browser(), [["tee", "M", 1]], { email: "mine@example.com" });
    expect((await owner.get("/account")).json().data).toMatchObject({ firstName: "Ada", phone: "" });
    expect((await owner.get("/account/orders")).json().page.total).toBe(0);
  });
  it("keeps customers out of each other's orders", async () => {
    const [a, b] = [await join("a1@example.com"), await join("b1@example.com")];
    const { id } = (await order(a, [["tee", "M", 1]], { email: "a1@example.com" })).json().data.order;
    expect((await a.get(`/account/orders/${id}`)).statusCode).toBe(200);
    expect((await b.get(`/account/orders/${id}`)).statusCode).toBe(404);
  });
});
