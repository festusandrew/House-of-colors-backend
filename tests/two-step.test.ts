import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessions, signInFailures, staff } from "../src/db/schema.ts";
import { hashPassword } from "../src/lib/crypto.ts";
import { base32, codeAt, matchCode, seal, unseal } from "../src/lib/two-step.ts";
import { appCode, PASSWORD, setUpApp, startStore, type Store } from "./helpers.ts";

let store: Store;
beforeAll(async () => { store = await startStore(); });
afterAll(() => store.stop());

/** Someone with a password and no authenticator app yet. */
async function newcomer() {
  const email = `new-${randomUUID().slice(0, 8)}@example.com`;
  await store.ctx.db.insert(staff).values({ email, name: "New", role: "manager", passwordHash: await hashPassword(PASSWORD) });
  const user = store.browser();
  return { user, email, next: (await user.post("/admin/sign-in", { email, password: PASSWORD })).json().data.next as string };
}
const giveCode = async (email: string, code: string) => {
  const user = store.browser();
  await user.post("/admin/sign-in", { email, password: PASSWORD });
  const response = await user.post("/admin/two-step/code", { code });
  return { user, status: response.statusCode, body: response.json() };
};

describe("codes", () => {
  it("match the published examples of the standard", () => {
    const secret = Buffer.from("12345678901234567890");
    // RFC 6238, appendix B, last six digits.
    for (const [seconds, code] of [[59, "287082"], [1111111109, "081804"], [1234567890, "005924"], [20000000000, "353130"]] as const) expect(codeAt(secret, Math.floor(seconds / 30))).toBe(code);
    expect(base32(secret)).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  });
  it("last a minute or so, and never work twice", () => {
    const secret = Buffer.from("12345678901234567890");
    const now = 1_800_000_000_000, step = now / 30_000;
    expect([-2, -1, 0, 1, 2].map((n) => matchCode(secret, codeAt(secret, step + n), 0, now))).toEqual([null, step - 1, step, step + 1, null]);
    expect(matchCode(secret, codeAt(secret, step), step, now)).toBeNull();
  });
  it("come from a secret that is encrypted, for one person only", () => {
    const secret = Buffer.from("12345678901234567890"), { config } = store.ctx;
    const sealed = seal(config, "ada", secret);
    expect(sealed.includes(secret)).toBe(false);
    expect(unseal(config, "ada", sealed)).toEqual(secret);
    expect(() => unseal(config, "bola", sealed)).toThrow();
    expect(() => unseal({ ...config, SECRETS_KEY: "another key of at least 32 characters" }, "ada", sealed)).toThrow();
  });
});

describe("two-step sign-in", () => {
  it("opens nothing with a password alone", async () => {
    const { user, next } = await newcomer();
    expect(next).toBe("setup");
    const paths = Object.entries((await store.app.inject("/docs/json")).json().paths as Record<string, object>).filter(([path]) => path.startsWith("/api/admin"));
    const open = [];
    for (const [path, methods] of paths) for (const method of Object.keys(methods)) {
      const url = path.replace("/api", "").replace(/\{\w+\}/g, "x");
      if (url === "/admin/sign-out") continue;
      const response = await user.send(method.toUpperCase(), url, method === "get" ? undefined : {});
      if (response.statusCode !== 401) open.push(url);
    }
    expect(open.sort()).toEqual(["/admin/password/forgot", "/admin/password/set", "/admin/sign-in", "/admin/two-step/code", "/admin/two-step/enable", "/admin/two-step/setup"]);
  });
  it("is set up at the first sign-in, then asked for every time", async () => {
    const { user, email } = await newcomer();
    const halfWay = user.cookies.hoc_staff;
    expect((await user.post("/admin/two-step/setup")).json().data.link).toContain("otpauth://totp/House%20of%20Colors%3A");
    expect((await user.post("/admin/two-step/enable", { code: "000000" })).json().fields).toHaveProperty("code");
    const { secret, recoveryCodes } = await setUpApp(user);
    expect(recoveryCodes).toHaveLength(10);
    expect((await user.get("/admin/me")).json().data).toMatchObject({ email, recoveryCodesLeft: 10 });
    expect(user.cookies.hoc_staff).not.toBe(halfWay);

    const other = store.browser();
    expect((await other.post("/admin/sign-in", { email, password: PASSWORD })).json().data).toEqual({ next: "code" });
    expect((await other.get("/admin/orders")).json().code).toBe("second_step");
    // The code used to set it up has been used.
    expect((await other.post("/admin/two-step/code", { code: appCode(secret) })).statusCode).toBe(400);
    const next = appCode(secret, 1);
    expect((await other.post("/admin/two-step/code", { code: `${next.slice(0, 3)} ${next.slice(3)}` })).statusCode).toBe(200);
    expect((await other.get("/admin/orders")).statusCode).toBe(200);
    expect((await giveCode(email, next)).status).toBe(400);
  });
  it("can't be replaced by someone with only the password", async () => {
    const owner = await store.staff("owner");
    const thief = store.browser();
    await thief.post("/admin/sign-in", { email: owner.email, password: PASSWORD });
    expect((await thief.post("/admin/two-step/setup")).statusCode).toBe(403);
    expect((await thief.post("/admin/two-step/enable", { code: "123456" })).statusCode).toBe(403);
    expect((await thief.post("/admin/two-step/recovery-codes", { code: "123456" })).statusCode).toBe(401);
    // Even someone at an open, signed-in computer needs a code.
    expect((await owner.post("/admin/two-step/setup")).statusCode).toBe(400);
  });
  it("stops guessing after five wrong codes, from anywhere, and records them", async () => {
    const owner = await store.staff("owner");
    for (let i = 0; i < 5; i++) expect((await giveCode(owner.email, "000000")).status).toBe(400);
    expect((await giveCode(owner.email, appCode(owner.secret, 1))).status).toBe(429);
    const wrong = (await owner.get("/admin/audit")).json().data.filter((a: any) => a.staff === owner.email && a.action === "gave a wrong sign-in code");
    expect(wrong).toHaveLength(5);
    await store.ctx.db.delete(signInFailures);
    expect((await giveCode(owner.email, appCode(owner.secret, 1))).status).toBe(200);
  });
  it("lets one code through once, even in two requests at the same moment", async () => {
    const owner = await store.staff("owner");
    const answers = await Promise.all(Array.from({ length: 4 }, () => giveCode(owner.email, appCode(owner.secret, 1))));
    expect(answers.filter((a) => a.status === 200)).toHaveLength(1);
  });
  it("accepts each recovery code once, however it is typed", async () => {
    const owner = await store.staff("owner");
    const [first, second] = owner.recoveryCodes as [string, string];
    const signedIn = await giveCode(owner.email, first.toLowerCase().replaceAll("-", " "));
    expect(signedIn.body.data.recoveryCodesLeft).toBe(9);
    expect((await giveCode(owner.email, first)).status).toBe(400);
    const [row] = await store.ctx.db.select().from(staff).where(eq(staff.email, owner.email));
    expect(JSON.stringify(row)).not.toContain(second);
    const fresh = (await owner.post("/admin/two-step/recovery-codes", { code: appCode(owner.secret, 1) })).json().data.recoveryCodes;
    expect(fresh).toHaveLength(10);
    expect((await giveCode(owner.email, second)).status).toBe(400);
  });
  it("moves to a new phone, and signs out everywhere else", async () => {
    const owner = await store.staff("owner");
    const { user: laptop } = await giveCode(owner.email, owner.recoveryCodes[0]!);
    const { secret } = (await owner.post("/admin/two-step/setup", { code: appCode(owner.secret, 1) })).json().data;
    // The old app works until the new one has shown a code.
    expect((await laptop.get("/admin/me")).statusCode).toBe(200);
    expect((await owner.post("/admin/two-step/enable", { code: appCode(secret) })).statusCode).toBe(200);
    expect((await owner.get("/admin/me")).statusCode).toBe(200);
    expect((await laptop.get("/admin/me")).statusCode).toBe(401);
    expect((await giveCode(owner.email, appCode(secret, 1))).status).toBe(200);
  });
  it("is still needed after a password reset", async () => {
    const owner = await store.staff("owner");
    await owner.post("/admin/password/forgot", { email: owner.email });
    const token = await store.linkFrom(owner.email, "password");
    const user = store.browser();
    await user.post("/admin/password/set", { token, password: PASSWORD });
    expect((await user.post("/admin/sign-in", { email: owner.email, password: PASSWORD })).json().data.next).toBe("code");
    expect((await user.get("/admin/me")).statusCode).toBe(401);
  });
  it("can be reset by an owner for someone else, but not for themselves", async () => {
    const owner = await store.staff("owner"), support = await store.staff("support");
    const list = (await owner.get("/admin/staff")).json().data;
    const idOf = (email: string) => list.find((s: any) => s.email === email).id;
    expect(list.find((s: any) => s.email === support.email).twoStep).toBe(true);
    expect((await support.post(`/admin/staff/${idOf(owner.email)}/two-step/reset`)).statusCode).toBe(403);
    expect((await owner.post(`/admin/staff/${idOf(owner.email)}/two-step/reset`)).statusCode).toBe(409);
    expect((await owner.post(`/admin/staff/${idOf(support.email)}/two-step/reset`)).statusCode).toBe(200);
    expect((await support.get("/admin/me")).statusCode).toBe(401);
    expect((await support.post("/admin/sign-in", { email: support.email, password: PASSWORD })).json().data.next).toBe("setup");
  });
  it("gives only a few minutes to finish", async () => {
    const { email } = await newcomer();
    const [row] = await store.ctx.db.select({ expiresAt: sessions.expiresAt }).from(sessions).innerJoin(staff, eq(staff.id, sessions.staffId)).where(eq(staff.email, email));
    expect(row!.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(15 * 60_000);
  });
});
