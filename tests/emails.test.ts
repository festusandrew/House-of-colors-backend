import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { staff } from "../src/db/schema.ts";
import { createBrevo } from "../src/lib/mailer.ts";
import { order, startStore, type Browser, type Store } from "./helpers.ts";

let store: Store, owner: Browser & { email: string };
beforeAll(async () => { store = await startStore({ env: { BREVO_API_KEY: "xkeysib-test" } }); owner = await store.staff("owner"); await store.staff("manager"); });
beforeEach(() => { store.outbox.length = 0; });
afterAll(() => store.stop());
const alerts = async () => { await store.runJobs(); return store.outbox.filter((e) => e.subject.startsWith("New order")); };

describe("telling the store about a purchase", () => {
  it("goes to every working owner until addresses are chosen, once per order", async () => {
    const second = await store.staff("owner");
    const gone = await store.staff("owner");
    await store.ctx.db.update(staff).set({ disabledAt: new Date() }).where(eq(staff.email, gone.email));
    const placed = (await order(store.browser(), [["tee", "M", 2]], { email: "buyer@example.com" })).json().data.order;
    const sent = await alerts();
    expect(sent).toHaveLength(1);
    expect([...sent[0]!.to].sort()).toEqual([owner.email, second.email].sort());
    expect(sent[0]!.subject).toBe(`New order ${placed.id}: ₦${placed.total.toLocaleString("en-NG")}`);
    for (const part of ["2 × The Studio Tee, M", "Ada Obi", "buyer@example.com", "1 Aminu Kano Crescent", "isn’t paid for yet", `/admin/orders/${placed.id}`]) expect(sent[0]!.text).toContain(part);
    // The shopper has their own email, without the store's notes.
    expect(store.outbox.find((e) => e.to === "buyer@example.com")!.text).not.toContain("/admin/");
    // Marking it paid tells the shopper, not the person who just did it.
    store.outbox.length = 0;
    expect((await owner.post(`/admin/orders/${placed.id}/paid`)).statusCode).toBeLessThan(300);
    expect(await alerts()).toHaveLength(0);
    expect(store.outbox).toHaveLength(1);
  });
  it("goes to the chosen addresses, which shoppers can't see", async () => {
    expect((await owner.patch("/admin/settings", { orderEmails: ["Sales@Example.com", "me@example.com"] })).statusCode).toBe(200);
    expect((await owner.patch("/admin/settings", { orderEmails: ["not an address"] })).statusCode).toBe(400);
    await order(store.browser(), [["tee", "M", 1]]);
    expect((await alerts()).map((e) => e.to)).toEqual([["sales@example.com", "me@example.com"]]);
    expect((await store.browser().get("/settings")).body).not.toContain("sales@example.com");
  });
});

describe("the test email", () => {
  it("goes to whoever asks, and says why it failed", async () => {
    expect((await owner.post("/admin/settings/test-email")).json()).toEqual({ data: { to: owner.email } });
    expect(store.outbox.map((e) => e.to)).toEqual([owner.email]);
    const working = store.ctx.mailer;
    store.ctx.mailer = { send: () => Promise.reject(new Error("Brevo 401: unrecognised IP address")) };
    const failed = await owner.post("/admin/settings/test-email");
    store.ctx.mailer = working;
    expect([failed.statusCode, failed.json().message]).toEqual([502, "The email service refused it. It said: Brevo 401: unrecognised IP address"]);
    const support = await store.staff("support");
    expect((await support.post("/admin/settings/test-email")).statusCode).toBe(403);
  });
  it("explains when no email service is connected", async () => {
    const plain = await startStore();
    const response = await (await plain.staff("owner")).post("/admin/settings/test-email");
    expect([response.statusCode, response.json().code]).toEqual([409, "no_email_service"]);
    await plain.stop();
  });
});

describe("Brevo", () => {
  it("is asked the way its documentation says, and a refusal is reported", async () => {
    const seen: unknown[] = [];
    let status = 201;
    const server = createServer((request, response) => {
      let text = "";
      request.on("data", (chunk) => { text += String(chunk); });
      request.on("end", () => { seen.push([request.method, request.url, request.headers["api-key"], JSON.parse(text)]); response.writeHead(status).end('{"message":"sender not valid"}'); });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const mailer = createBrevo({ apiKey: "xkeysib-x", from: "House of Colors <shop@gmail.com>", baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    await mailer.send({ to: ["a@example.com", "b@example.com"], subject: "Hello", text: "Hi" });
    const sender = { name: "House of Colors", email: "shop@gmail.com" };
    expect(seen).toEqual([["POST", "/v3/smtp/email", "xkeysib-x", { sender, replyTo: sender, to: [{ email: "a@example.com" }, { email: "b@example.com" }], subject: "Hello", textContent: "Hi" }]]);
    status = 400;
    await expect(mailer.send({ to: "a@example.com", subject: "Hello", text: "Hi" })).rejects.toThrow(/Brevo 400.*sender not valid/);
    server.close();
  });
  it("needs a real sender in production", () => {
    const live = { NODE_ENV: "production", DATABASE_URL: "postgres://x", SITE_URL: "https://a.com", PUBLIC_API_URL: "https://api.a.com", SECRETS_KEY: "x".repeat(32), EMAIL_TO_LOG: "true", BREVO_API_KEY: "xkeysib-x" };
    expect(() => loadConfig(live)).toThrow(/MAIL_FROM/);
    expect(loadConfig({ ...live, MAIL_FROM: "Shop <me@gmail.com>" }).BREVO_API_KEY).toBe("xkeysib-x");
    expect(() => loadConfig({ ...live, MAIL_FROM: "Shop <me@gmail.com>", BREVO_API_KEY: "xsmtpsib-x" })).toThrow(/starts with xkeysib-/);
  });
});
