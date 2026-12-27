import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { jobs, orders } from "../src/db/schema.ts";
import { expireUnpaidOrders } from "../src/modules/orders/service.ts";
import { followUpRefunds } from "../src/modules/payments/service.ts";
import { order, startStore, type Browser, type Store } from "./helpers.ts";

let store: Store, user: Browser, admin: Browser;
beforeAll(async () => { store = await startStore({ paystack: true }); admin = await store.staff("manager"); });
beforeEach(async () => { await store.setStock("tee", "M", null); user = store.browser(); store.outbox.length = 0; store.paystack.down = false; });
afterAll(() => store.stop());

const place = async (extra = {}) => (await order(user, [["tee", "M", 1]], { payment: "card", ...extra })).json().data;
const referenceOf = (payment: { url: string }) => payment.url.split("/").pop()!;
const pay = (reference: string, amount?: number) => {
  const charge = store.paystack.charges.get(reference)!;
  charge.status = "success";
  return store.webhook("charge.success", { reference, amount: amount ?? charge.amount, currency: "NGN" });
};
const details = async (id: string) => (await admin.get(`/admin/orders/${id}`)).json().data.order;
const makeLate = (id: string) => store.ctx.db.update(orders).set({ paymentDueAt: new Date(Date.now() - 1000) }).where(eq(orders.number, id));

describe("paying online", () => {
  it("sends kobo to Paystack, and confirms once the webhook arrives", async () => {
    const { order: placed, payment } = await place();
    const sent = store.paystack.requests.findLast((r) => r.path === "/transaction/initialize")!.body;
    expect(sent).toMatchObject({ amount: placed.total * 100, currency: "NGN", email: "ada@example.com", channels: ["card"], callback_url: "http://localhost:3000/checkout/complete" });
    await store.runJobs();
    expect(store.outbox).toHaveLength(0);
    expect((await pay(referenceOf(payment))).statusCode).toBe(200);
    await pay(referenceOf(payment));
    await store.runJobs();
    expect(store.outbox.map((e) => e.subject)).toEqual([`Order ${placed.id} confirmed`]);
    expect((await details(placed.id)).log.filter((e: any) => e.text === "Payment received")).toHaveLength(1);
  });
  it("refuses forged webhooks and short payments", async () => {
    const { order: placed, payment } = await place();
    const reference = referenceOf(payment);
    expect((await store.webhook("charge.success", { reference, amount: 1e9, currency: "NGN" }, "sk_wrong")).statusCode).toBe(401);
    await store.webhook("charge.success", { reference, amount: 1e9, currency: "USD" });
    expect((await details(placed.id)).paymentStatus).toBe("pending");
    await pay(reference, 100_000);
    const now = await details(placed.id);
    expect(now).toMatchObject({ paymentStatus: "pending", payments: [{ amount: 1000, status: "paid" }] });
    // The rest can be collected, or the short payment refunded.
    const rest = (await user.post("/orders/pay", { number: placed.id, email: "ada@example.com" })).json().data.payment;
    await pay(referenceOf(rest));
    expect((await details(placed.id)).paymentStatus).toBe("paid");
  });
  it("checks with Paystack itself when the shopper comes back", async () => {
    const { payment } = await place();
    const reference = referenceOf(payment);
    expect((await user.post("/payments/confirm", { reference })).json().data.paymentStatus).toBe("pending");
    store.paystack.charges.get(reference)!.status = "success";
    expect((await user.post("/payments/confirm", { reference })).json().data.paymentStatus).toBe("paid");
  });
  it("keeps the order when Paystack is down, and lets the shopper try again", async () => {
    store.paystack.down = true;
    const { order: placed, payment, paymentProblem } = await place({ email: "retry@example.com" });
    expect(payment).toBeNull();
    expect(paymentProblem).toContain("try again");
    store.paystack.down = false;
    const again = () => user.post("/orders/pay", { number: placed.id, email: "retry@example.com" });
    const { url } = (await again()).json().data.payment;
    expect(url).toContain("checkout.paystack.test");
    expect((await again()).json().data.payment.url).toBe(url);
  });
  it("opens one payment page, however many times it is asked for at once", async () => {
    store.paystack.down = true;
    const { order: placed } = await place({ email: "many@example.com" });
    store.paystack.down = false;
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
  it("are kept if Paystack says the money did arrive", async () => {
    const { order: placed, payment } = await place();
    store.paystack.charges.get(referenceOf(payment))!.status = "success";
    await makeLate(placed.id);
    await expireUnpaidOrders(store.ctx);
    expect(await details(placed.id)).toMatchObject({ status: "Received", paymentStatus: "paid" });
  });
  it("are still cancelled after a payment that was too small", async () => {
    const { order: placed, payment } = await place();
    await pay(referenceOf(payment), 100_000);
    await makeLate(placed.id);
    await expireUnpaidOrders(store.ctx);
    expect((await details(placed.id)).status).toBe("Cancelled");
    expect((await admin.post(`/admin/orders/${placed.id}/refund`, { amount: 1000 })).statusCode).toBe(200);
  });
  it("are not cancelled while Paystack cannot be reached", async () => {
    const { order: placed } = await place();
    await makeLate(placed.id);
    store.paystack.down = true;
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
  const paid = async () => { const { order: placed, payment } = await place(); await pay(referenceOf(payment)); return { placed, reference: referenceOf(payment) }; };
  const refund = (id: string, amount: number) => admin.post(`/admin/orders/${id}/refund`, { amount });

  it("go through Paystack once, and finish when it says so", async () => {
    const { placed, reference } = await paid();
    expect((await refund(placed.id, 1)).statusCode).toBe(400);
    const both = await Promise.all([refund(placed.id, placed.total), refund(placed.id, placed.total)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    await store.runJobs();
    expect(store.paystack.refunds.filter((r) => r.transaction === reference)).toHaveLength(1);
    expect((await details(placed.id)).paymentStatus).toBe("refunding");
    // An event that disagrees with Paystack's own records changes nothing.
    await store.webhook("refund.failed", { transaction_reference: reference });
    expect((await details(placed.id)).paymentStatus).toBe("refunding");
    store.paystack.refunds.find((r) => r.transaction === reference)!.status = "processed";
    await store.webhook("refund.processed", { transaction_reference: reference, amount: String(placed.total * 100) });
    expect((await details(placed.id)).paymentStatus).toBe("refunded");
  });
  it("can be tried again after failing", async () => {
    const { placed, reference } = await paid();
    await refund(placed.id, placed.total);
    await store.runJobs();
    store.paystack.refunds.find((r) => r.transaction === reference)!.status = "failed";
    await store.webhook("refund.failed", { transaction_reference: reference });
    expect((await details(placed.id)).paymentStatus).toBe("paid");
    await refund(placed.id, placed.total);
    // The first failure, sent again, must not undo the second refund, before or after it goes out.
    await store.webhook("refund.failed", { transaction_reference: reference });
    await store.runJobs();
    await store.webhook("refund.failed", { transaction_reference: reference });
    expect((await details(placed.id)).paymentStatus).toBe("refunding");
    expect(new Set(store.paystack.refunds.filter((r) => r.transaction === reference).map((r) => r.reference)).size).toBe(2);
  });
  it("are retried while Paystack is down, then handed back to staff", async () => {
    const { placed } = await paid();
    await store.runJobs();
    await refund(placed.id, placed.total);
    store.paystack.down = true;
    for (let i = 0; i < 8; i++) { await store.runJobs(); await store.ctx.db.update(jobs).set({ runAt: sql`now() - interval '1 second'` }); }
    // Nobody knows yet whether it went through, so it waits until Paystack can be asked.
    await followUpRefunds(store.ctx);
    expect((await details(placed.id)).paymentStatus).toBe("refunding");
    store.paystack.down = false;
    await followUpRefunds(store.ctx);
    expect((await details(placed.id)).paymentStatus).toBe("paid");
    const [job] = await store.ctx.db.select().from(jobs).where(eq(jobs.kind, "refund"));
    expect(job).toMatchObject({ attempts: 8, failedAt: expect.any(Date) });
  });
  it("finish even if the webhook never comes", async () => {
    const { placed, reference } = await paid();
    await refund(placed.id, placed.total);
    await store.runJobs();
    store.paystack.refunds.find((r) => r.transaction === reference)!.status = "processed";
    await followUpRefunds(store.ctx);
    expect((await details(placed.id)).paymentStatus).toBe("refunded");
  });
  it("of part of an order, made in Paystack, leave the order as it is", async () => {
    const { placed, reference } = await paid();
    for (let i = 0; i < 2; i++) await store.webhook("refund.processed", { transaction_reference: reference, amount: "100000", refund_reference: "TRF_1" });
    const now = await details(placed.id);
    expect(now.paymentStatus).toBe("paid");
    expect(now.log.filter((e: any) => e.text.startsWith("₦1,000 of"))).toHaveLength(1);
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
    const online = now.payments.find((p: any) => p.provider === "paystack");
    const after = await admin.post(`/admin/orders/${placed.id}/refund`, { amount: placed.total, paymentId: online.id });
    expect(after.json().data.order.paymentStatus).toBe("paid");
  });
});
