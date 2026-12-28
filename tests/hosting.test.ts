import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { createResend } from "../src/lib/mailer.ts";
import { startStore, type Store } from "./helpers.ts";

const KEY = "a-website-key-for-tests-0123456789";
let store: Store;
beforeAll(async () => { store = await startStore({ websiteKey: KEY }); });
afterAll(() => store.stop());

describe("requests passed on by the website", () => {
  /** How many of `times` tracking requests get past the limit of 10 a minute. */
  const allowed = async (times: number, headers: (n: number) => Record<string, string>, remoteAddress = "10.1.1.1") => {
    let count = 0;
    for (let n = 0; n < times; n++) {
      const response = await store.app.inject({ method: "POST", url: "/api/orders/track", payload: { number: "HOC-AAAAAAAA", email: "a@example.com" }, headers: headers(n), remoteAddress });
      if (response.statusCode !== 429) count++;
    }
    return count;
  };
  it("are counted per visitor, though all come from one address", async () => {
    expect(await allowed(12, () => ({ "x-website-key": KEY, "x-visitor-ip": "41.0.0.1" }))).toBe(10);
    expect(await allowed(3, () => ({ "x-website-key": KEY, "x-visitor-ip": "41.0.0.2" }))).toBe(3);
  });
  it("cannot be faked to get around the limits", async () => {
    expect(await allowed(12, (n) => ({ "x-visitor-ip": `41.0.1.${n}` }), "10.1.1.2")).toBe(10);
    expect(await allowed(12, (n) => ({ "x-website-key": "a-guess-at-the-key-0123456789012", "x-visitor-ip": `41.0.2.${n}` }), "10.1.1.3")).toBe(10);
  });
  it("count wrong passwords per visitor too", async () => {
    const { email } = await store.staff("support");
    const attempt = (ip: string) => store.app.inject({ method: "POST", url: "/api/admin/sign-in", payload: { email, password: "not the password" }, headers: { "x-website-key": KEY, "x-visitor-ip": ip } });
    for (let n = 0; n < 8; n++) expect((await attempt("41.0.3.1")).statusCode).toBe(401);
    expect((await attempt("41.0.3.1")).statusCode).toBe(429);
    expect((await attempt("41.0.3.2")).statusCode).toBe(401);
  });
});

describe("sending email over the web", () => {
  it("sends it once, and reports a refusal so the job tries again", async () => {
    const seen: { auth: string | undefined; body: unknown }[] = [];
    let status = 200;
    const server = createServer((request, response) => {
      let text = "";
      request.on("data", (chunk) => { text += String(chunk); });
      request.on("end", () => { seen.push({ auth: request.headers.authorization, body: JSON.parse(text) }); response.writeHead(status).end('{"message":"not verified"}'); });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const mailer = createResend({ apiKey: "re_test", from: "Shop <shop@example.com>", baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    const email = { to: "ada@example.com", subject: "Hello", text: "Hi Ada" };
    await mailer.send(email);
    expect(seen).toEqual([{ auth: "Bearer re_test", body: { from: "Shop <shop@example.com>", to: ["ada@example.com"], subject: "Hello", text: "Hi Ada" } }]);
    status = 403;
    await expect(mailer.send(email)).rejects.toThrow(/403.*not verified/);
    server.close();
  });
  it("is required in production, except on a test site that takes no real money", () => {
    const live = { NODE_ENV: "production", DATABASE_URL: "postgres://x", SITE_URL: "https://a.com", PUBLIC_API_URL: "https://api.a.com", FLUTTERWAVE_SECRET_HASH: "0123456789abcdef" };
    expect(() => loadConfig(live)).toThrow(/RESEND_API_KEY/);
    expect(loadConfig({ ...live, RESEND_API_KEY: "re_x" }).RESEND_API_KEY).toBe("re_x");
    expect(loadConfig({ ...live, EMAIL_TO_LOG: "true", FLUTTERWAVE_SECRET_KEY: "FLWSECK_TEST-x" }).EMAIL_TO_LOG).toBe(true);
    expect(() => loadConfig({ ...live, EMAIL_TO_LOG: "true", FLUTTERWAVE_SECRET_KEY: "FLWSECK-x" })).toThrow(/only for test sites/);
  });
});
