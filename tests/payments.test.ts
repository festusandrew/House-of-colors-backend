import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { jobs, orders, payments } from "../src/db/schema.ts";
import { expireUnpaidOrders } from "../src/modules/orders/service.ts";
import { followUpRefunds } from "../src/modules/payments/service.ts";
import { order, startStore, type Browser, type Store } from "./helpers.ts";

let store: Store, user: Browser, admin: Browser;
beforeAll(async () => { store = await startStore({ payments: true }); admin = await store.staff("manager"); });
beforeEach(async () => { await store.setStock("tee", "M", null); user = store.browser(); store.outbox.length = 0; Object.assign(store.flutterwave, { down: false, loseRefundAnswers: false }); });
afterAll(() => store.stop());

const place = async (extra = {}) => (await order(user, [["tee", "M", 1]], { payment: "card", ...extra })).json().data;
const referenceOf = (payment: { url: string }) => payment.url.split("/").pop()!;
type Charge = ReturnType<Store["flutterwave"]["attempt"]>;
type Refund = ReturnType<Store["flutterwave"]["addRefund"]>;
const charged = (charge: Charge, over = {}) => store.webhook({ event: "charge.completed", data: { ...charge, charged_amount: charge.amount, ...over } });
const refunded = (refund: Refund) => store.webhook({ id: refund.id, AmountRefunded: refund.amount_refunded, status: refund.status, FlwRef: refund.flw_ref, comments: refund.comment, TransactionId: 1 });
const pay = async (reference: string, amount?: number) => {
  const charge = store.flutterwave.attempt(reference, amount ? { amount } : {});
  return { charge, response: await charged(charge) };
};
const details = async (id: string) => (await admin.get(`/admin/orders/${id}`)).json().data.order;
const makeLate = (id: string) => store.ctx.db.update(orders).set({ paymentDueAt: new Date(Date.now() - 1000) }).where(eq(orders.number, id));

describe("paying online", () => {
  it("opens Flutterwave's page, and confirms once the webhook arrives", async () => {
    const { order: placed, payment } = await place();
    const sent = store.flutterwave.requests.findLast((r) => r.path === "/payments")!.body;
    expect(sent).toMatchObject({ amount: placed.total, currency: "NGN", customer: { email: "ada@example.com", name: "Ada Obi" }, payment_options: "card", redirect_url: "http://localhost:3000/checkout/complete" });
    // The page closes no later than the order would be cancelled.
    expect(sent.configurations.session_duration).toBeGreaterThan(55);
    expect(sent.configurations.session_duration).toBeLessThanOrEqual(60);
    await store.runJobs();
    expect(store.outbox).toHaveLength(0);
    const { charge, response } = await pay(referenceOf(payment));
    expect(response.statusCode).toBe(200);
    await charged(charge);
    await store.runJobs();
    expect(store.outbox.map((e) => e.subject)).toEqual([`Order ${placed.id} confirmed`]);
    expect((await details(placed.id)).log.filter((e: any) => e.text === "Payment received")).toHaveLength(1);
  });
  it("offers only a bank transfer when that was chosen", async () => {
    await place({ payment: "transfer" });
    expect(store.flutterwave.requests.findLast((r) => r.path === "/payments")!.body.payment_options).toBe("banktransfer");
  });
  it("believes Flutterwave's records, never the webhook", async () => {
    const { order: placed, payment } = await place();
    const reference = referenceOf(payment);
    const status = async () => (await details(placed.id)).paymentStatus;
    const invented = { event: "charge.completed", data: { id: 1, tx_ref: reference, amount: placed.total, currency: "NGN", status: "successful" } };
    expect((await store.webhook(invented, "a-guess-at-the-secret-hash")).statusCode).toBe(401);
    // Even with the right hash, a payment Flutterwave does not know about is nothing.
    expect((await store.webhook(invented)).statusCode).toBe(200);
    expect(await status()).toBe("pending");
    await charged(store.flutterwave.attempt(reference, { currency: "USD" }));
    await charged(store.flutterwave.attempt(reference, { status: "failed" }), { status: "successful" });
    // Someone else's real payment, renamed to look like this one.
    const other = await place({ email: "other@example.com" });
    await charged(store.flutterwave.attempt(referenceOf(other.payment)), { tx_ref: reference });
    expect(await status()).toBe("pending");
  });
  it("does not accept a short payment as payment in full", async () => {
    const { order: placed, payment } = await place();
    await pay(referenceOf(payment), 1000);
    expect(await details(placed.id)).toMatchObject({ paymentStatus: "pending", payments: [{ amount: 1000, status: "paid" }] });
    // The rest can be collected, or the short payment refunded.
    const rest = (await user.post("/orders/pay", { number: placed.id, email: "ada@example.com" })).json().data.payment;
    expect(store.flutterwave.requests.findLast((r) => r.path === "/payments")!.body.amount).toBe(placed.total - 1000);
    await pay(referenceOf(rest));
    expect((await details(placed.id)).paymentStatus).toBe("paid");
  });
  it("checks with Flutterwave itself when the shopper comes back", async () => {
    const { payment } = await place();
    const reference = referenceOf(payment);
    const confirm = async (transactionId?: string) => (await user.post("/payments/confirm", { reference, transactionId })).json().data.paymentStatus;
    expect(await confirm()).toBe("pending");
    // Another shopper's transaction number does not help.
    const other = await place({ email: "other@example.com" });
    expect(await confirm(String(store.flutterwave.attempt(referenceOf(other.payment)).id))).toBe("pending");
    const charge = store.flutterwave.attempt(reference);
    expect(await confirm(String(charge.id))).toBe("paid");
  });
  it("finds a payment that was followed by a failed try", async () => {
    const { payment } = await place();
    const reference = referenceOf(payment);
    store.flutterwave.attempt(reference);
    store.flutterwave.attempt(reference, { status: "failed" });
    expect((await user.post("/payments/confirm", { reference })).json().data.paymentStatus).toBe("paid");
  });
  it("opens a new page once the old one has closed, and still accepts money from the old one", async () => {
    const { order: placed, payment } = await place({ email: "slow@example.com" });
    const again = async () => (await user.post("/orders/pay", { number: placed.id, email: "slow@example.com" })).json().data.payment.url;
    expect(await again()).toBe(payment.url);
    await store.ctx.db.update(payments).set({ urlExpiresAt: new Date(Date.now() - 1000) }).where(eq(payments.reference, referenceOf(payment)));
    const second = await again();
    expect(second).not.toBe(payment.url);
    expect(await again()).toBe(second);
    await pay(referenceOf(payment));
    expect((await details(placed.id)).paymentStatus).toBe("paid");
  });
  it("asks Flutterwave to send the webhook again when it cannot be checked", async () => {
    const { order: placed, payment } = await place();
    const charge = store.flutterwave.attempt(referenceOf(payment));
    store.flutterwave.down = true;
    expect((await charged(charge)).statusCode).toBeGreaterThanOrEqual(500);
    store.flutterwave.down = false;
    expect((await charged(charge)).statusCode).toBe(200);
    expect((await details(placed.id)).paymentStatus).toBe("paid");
  });
  it("keeps the order when Flutterwave is down, and lets the shopper try again", async () => {
    store.flutterwave.down = true;
    const { order: placed, payment, paymentProblem } = await place({ email: "retry@example.com" });
    expect(payment).toBeNull();
    expect(paymentProblem).toContain("try again");
    store.flutterwave.down = false;
    const again = () => user.post("/orders/pay", { number: placed.id, email: "retry@example.com" });
    const { url } = (await again()).json().data.payment;
    expect(url).toContain("checkout.flutterwave.test");
    expect((await again()).json().data.payment.url).toBe(url);
  });
  it("opens one payment page, however many times it is asked for at once", async () => {
    store.flutterwave.down = true;
    const { order: placed } = await place({ email: "many@example.com" });
    store.flutterwave.down = false;
    const asked = await Promise.all(Array.from({ length: 5 }, () => user.post("/orders/pay", { number: placed.id, email: "many@example.com" })));
    expect(new Set(asked.map((r) => r.json().data.payment?.url)).size).toBe(1);
  });
  it("won't pack an order nobody has paid for", async () => {
    const { order: placed } = await place();
    const response = await admin.patch(`/admin/orders/${placed.id}`, { status: "Packed" });
    expect(response.statusCode).toBe(409);
    expect(response.json().message).toContain("hasn’t been paid");
  });
});

describe("orders nobody pays for", () => {
  it("are cancelled after the time limit and their stock returned", async () => {
    await store.setStock("tee", "M", 4);
    const { order: placed } = await place();
    expect(await store.stock("tee", "M")).toBe(3);
    await makeLate(placed.id);
    await Promise.all([expireUnpaidOrders(store.ctx), expireUnpaidOrders(store.ctx)]);
    expect((await details(placed.id)).status).toBe("Cancelled");
    expect(await store.stock("tee", "M")).toBe(4);
  });
  it("are kept if Flutterwave says the money did arrive", async () => {
    const { order: placed, payment } = await place();
    store.flutterwave.attempt(referenceOf(payment));
    await makeLate(placed.id);
    await expireUnpaidOrders(store.ctx);
    expect(await details(placed.id)).toMatchObject({ status: "Received", paymentStatus: "paid" });
  });
  it("are still cancelled after a payment that was too small", async () => {
    const { order: placed, payment } = await place();
    await pay(referenceOf(payment), 1000);
    await makeLate(placed.id);
    await expireUnpaidOrders(store.ctx);
    expect((await details(placed.id)).status).toBe("Cancelled");
    expect((await admin.post(`/admin/orders/${placed.id}/refund`, { amount: 1000 })).statusCode).toBe(200);
  });
  it("are not cancelled while Flutterwave cannot be reached", async () => {
    const { order: placed } = await place();
    await makeLate(placed.id);
    store.flutterwave.down = true;
    await expireUnpaidOrders(store.ctx);
    expect((await details(placed.id)).status).toBe("Received");
  });
  it("are flagged to staff if the money comes after cancelling", async () => {
    await admin.patch("/admin/settings", { supportEmail: "help@example.com" });
    const { order: placed, payment } = await place();
    await admin.patch(`/admin/orders/${placed.id}`, { status: "Cancelled" });
    await pay(referenceOf(payment));
    await store.runJobs();
    expect(await details(placed.id)).toMatchObject({ status: "Cancelled", paymentStatus: "paid" });
    expect(store.outbox.some((e) => e.to === "help@example.com" && e.text.includes("after it was cancelled"))).toBe(true);
  });
});

describe("refunds", () => {
  const paid = async () => { const { order: placed, payment } = await place(); const { charge } = await pay(referenceOf(payment)); return { placed, charge }; };
  const refund = (id: string, amount: number) => admin.post(`/admin/orders/${id}/refund`, { amount });
  const sent = (charge: Charge) => store.flutterwave.refunds.filter((r) => r.transaction === charge.id);
  const status = async (id: string) => (await details(id)).paymentStatus;
  const retryJobs = async (times: number) => { for (let i = 0; i < times; i++) { await store.runJobs(); await store.ctx.db.update(jobs).set({ runAt: sql`now() - interval '1 second'` }); } };

  it("go through Flutterwave once, and finish when the customer has the money", async () => {
    const { placed, charge } = await paid();
    expect((await refund(placed.id, 1)).statusCode).toBe(400);
    const both = await Promise.all([refund(placed.id, placed.total), refund(placed.id, placed.total)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    await store.runJobs();
    expect(sent(charge)).toHaveLength(1);
    expect(store.flutterwave.requests.findLast((r) => r.path.endsWith("/refund"))!.path).toBe(`/transactions/${charge.id}/refund`);
    // Plain "completed" only means it has started.
    await refunded(sent(charge)[0]!);
    expect(await status(placed.id)).toBe("refunding");
    sent(charge)[0]!.status = "completed-mpgs";
    await refunded(sent(charge)[0]!);
    expect(await status(placed.id)).toBe("refunded");
  });
  it("are not sent twice when the first answer is lost", async () => {
    const { placed, charge } = await paid();
    await store.runJobs();
    await refund(placed.id, placed.total);
    store.flutterwave.loseRefundAnswers = true;
    await retryJobs(3);
    expect(sent(charge)).toHaveLength(1);
    expect(await status(placed.id)).toBe("refunding");
  });
  it("can be tried again after failing", async () => {
    const { placed, charge } = await paid();
    await refund(placed.id, placed.total);
    await store.runJobs();
    const first = sent(charge)[0]!;
    first.status = "failed";
    await refunded(first);
    expect(await status(placed.id)).toBe("paid");
    await refund(placed.id, placed.total);
    // The first failure, sent again, must not undo the second refund, before or after it goes out.
    await refunded(first);
    expect(await status(placed.id)).toBe("refunding");
    await store.runJobs();
    await refunded(first);
    expect(await status(placed.id)).toBe("refunding");
    expect(sent(charge)).toHaveLength(2);
  });
  it("are retried while Flutterwave is down, then handed back to staff", async () => {
    const { placed } = await paid();
    await store.runJobs();
    await refund(placed.id, placed.total);
    store.flutterwave.down = true;
    await retryJobs(8);
    // Nobody knows yet whether it went through, so it waits until Flutterwave can be asked.
    await followUpRefunds(store.ctx);
    expect(await status(placed.id)).toBe("refunding");
    store.flutterwave.down = false;
    await followUpRefunds(store.ctx);
    expect(await status(placed.id)).toBe("paid");
    const [job] = await store.ctx.db.select().from(jobs).where(eq(jobs.kind, "refund"));
    expect(job).toMatchObject({ attempts: 8, failedAt: expect.any(Date) });
  });
  it("finish even if the webhook never comes", async () => {
    const { placed, charge } = await paid();
    await refund(placed.id, placed.total);
    await store.runJobs();
    sent(charge)[0]!.status = "completed-bank-transfer";
    await followUpRefunds(store.ctx);
    expect(await status(placed.id)).toBe("refunded");
  });
  it("that Flutterwave never confirms are flagged once, and staff can finish them", async () => {
    const { placed, charge } = await paid();
    const finish = async () => { const now = await details(placed.id); return admin.post(`/admin/orders/${placed.id}/refunded`, { paymentId: now.payments[0].id }); };
    expect((await finish()).statusCode).toBe(409);
    await refund(placed.id, placed.total);
    expect((await finish()).json().message).toContain("hasn’t been sent");
    await store.runJobs();
    sent(charge)[0]!.meta = JSON.stringify({ disburse_status: "failed" });
    await followUpRefunds(store.ctx);
    await followUpRefunds(store.ctx);
    const now = await details(placed.id);
    expect(now.paymentStatus).toBe("refunding");
    expect(now.log.filter((e: any) => e.text.includes("hasn’t confirmed"))).toHaveLength(1);
    const support = await store.staff("support");
    expect((await support.post(`/admin/orders/${placed.id}/refunded`, { paymentId: now.payments[0].id })).statusCode).toBe(403);
    expect((await finish()).json().data.order).toMatchObject({ paymentStatus: "refunded", log: [{ text: expect.stringContaining("completed"), by: "manager" }, ...now.log] });
  });
  it("made on Flutterwave's website show up here", async () => {
    const part = await paid();
    const some = store.flutterwave.addRefund(part.charge, { amount_refunded: 1000 });
    for (let i = 0; i < 2; i++) await refunded(some);
    const now = await details(part.placed.id);
    expect(now.paymentStatus).toBe("paid");
    expect(now.log.filter((e: any) => e.text.startsWith("₦1,000 of"))).toHaveLength(1);

    const whole = await paid();
    const all = store.flutterwave.addRefund(whole.charge);
    await refunded(all);
    expect(await status(whole.placed.id)).toBe("refunding");
    all.status = "completed-mpgs";
    await refunded(all);
    expect(await status(whole.placed.id)).toBe("refunded");
    // One nobody at Flutterwave has heard of is ignored.
    const { placed, charge } = await paid();
    await refunded({ ...all, id: 1, flw_ref: charge.flw_ref });
    expect(await status(placed.id)).toBe("paid");
  });
  it("of bank transfers are only recorded", async () => {
    const { order: placed } = await place({ payment: "transfer" });
    expect((await admin.post(`/admin/orders/${placed.id}/paid`)).json().data.order.paymentStatus).toBe("paid");
    expect((await admin.post(`/admin/orders/${placed.id}/paid`)).statusCode).toBe(409);
    expect((await refund(placed.id, placed.total)).json().data.order.paymentStatus).toBe("refunded");
  });
  it("notices when an order is paid twice", async () => {
    const { order: placed, payment } = await place();
    await admin.post(`/admin/orders/${placed.id}/paid`);
    await pay(referenceOf(payment));
    const now = await details(placed.id);
    expect(now.log[0].text).toContain("Paid twice");
    await store.runJobs();
    expect(store.outbox.some((e) => e.text.includes("was paid twice"))).toBe(true);
    expect((await refund(placed.id, placed.total)).json().message).toContain("more than once");
    const online = now.payments.find((p: any) => p.provider === "flutterwave");
    const after = await admin.post(`/admin/orders/${placed.id}/refund`, { amount: placed.total, paymentId: online.id });
    expect(after.json().data.order.paymentStatus).toBe("paid");
  });
});
