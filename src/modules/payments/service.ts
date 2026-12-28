import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import type { Context } from "../../context.ts";
import type { Executor, Tx } from "../../db/client.ts";
import { jobs, orderEvents, orders, payments } from "../../db/schema.ts";
import { minutesFromNow } from "../../lib/dates.ts";
import { AppError, conflict } from "../../lib/errors.ts";
import { enqueue } from "../jobs/queue.ts";
import { MAX_PAGE_MINUTES } from "./flutterwave.ts";
import type { PaymentEvent, Receipt } from "./provider.ts";

type Order = typeof orders.$inferSelect;
type Payment = typeof payments.$inferSelect;
const naira = (amount: number) => `₦${amount.toLocaleString("en-NG")}`;

/** What is still owed. Less than the total only if a payment came in short. */
export async function amountDue(db: Executor, order: Pick<Order, "id" | "total">) {
  const [row] = await db.select({ paid: sql<number>`coalesce(sum(${payments.amount}), 0)::int` }).from(payments).where(and(eq(payments.orderId, order.id), eq(payments.status, "paid")));
  return Math.max(0, order.total - row!.paid);
}

/** The payment page closes when the order would be cancelled. At least a few minutes, or nobody could finish. */
const minutesToPay = (ctx: Context, order: Order) =>
  Math.min(MAX_PAGE_MINUTES, Math.max(5, order.paymentDueAt ? Math.floor((order.paymentDueAt.getTime() - Date.now()) / 60_000) : ctx.config.PAYMENT_WINDOW_MINUTES));

/** The payment page for an order. There is only ever one open, so nobody can pay on two. */
export async function startPayment(ctx: Context, order: Order): Promise<string> {
  for (let attempt = 0; attempt < 12; attempt++) {
    const step = await ctx.db.transaction(async (tx) => {
      const [current] = await tx.select().from(orders).where(eq(orders.id, order.id)).for("update");
      if (current!.paymentStatus !== "pending" || current!.status === "Cancelled") throw conflict("This order no longer needs a payment. Reload the page.");
      const [open] = await tx.select().from(payments).where(and(eq(payments.orderId, order.id), eq(payments.status, "started")));
      if (open?.url && (!open.urlExpiresAt || open.urlExpiresAt > new Date())) return { url: open.url };
      if (open && !open.url && open.createdAt > minutesFromNow(-1)) return null;
      // Its page has closed, or the server stopped before anyone was given the link.
      if (open) await tx.update(payments).set({ status: "failed" }).where(eq(payments.id, open.id));
      // Saved before calling out, so a payment can never arrive for a reference we do not know.
      const [payment] = await tx.insert(payments).values({ orderId: order.id, provider: "flutterwave", reference: `${order.number}-${randomBytes(6).toString("hex")}`, amount: await amountDue(tx, order) }).returning();
      return { payment: payment!, minutes: minutesToPay(ctx, current!) };
    });
    if (!step) { await wait(400); continue; } // Another request is opening the page right now.
    if (step.payment === undefined) return step.url;
    const { id, reference, amount } = step.payment;
    try {
      const { url } = await ctx.payments!.start({ reference, amount, minutes: step.minutes, email: order.email, name: `${order.firstName} ${order.lastName}`, method: order.paymentMethod, orderNumber: order.number, returnUrl: `${ctx.config.SITE_URL}/checkout/complete` });
      await ctx.db.update(payments).set({ url, urlExpiresAt: minutesFromNow(step.minutes) }).where(eq(payments.id, id));
      return url;
    } catch (error) {
      await ctx.db.update(payments).set({ status: "failed" }).where(eq(payments.id, id));
      throw error;
    }
  }
  throw new AppError(502, "payment_unavailable", "The payment page is taking too long. Please try again.");
}

/** An order's payment status follows from its payments. */
export async function syncPaymentStatus(tx: Tx, orderId: string) {
  const [order] = await tx.select().from(orders).where(eq(orders.id, orderId));
  const statuses = (await tx.select({ status: payments.status }).from(payments).where(eq(payments.orderId, orderId))).map((p) => p.status);
  const paid = statuses.includes("paid") && (await amountDue(tx, order!)) === 0;
  const paymentStatus = paid ? "paid" : (["refunding", "refunded"] as const).find((s) => statuses.includes(s)) ?? "pending";
  await tx.update(orders).set({ paymentStatus }).where(eq(orders.id, orderId));
}

/** Adds to the order's history, unless the same thing is already there. True if it was new. */
async function note(tx: Tx, orderId: string, text: string) {
  const [same] = await tx.select({ id: orderEvents.id }).from(orderEvents).where(and(eq(orderEvents.orderId, orderId), eq(orderEvents.text, text)));
  if (!same) await tx.insert(orderEvents).values({ orderId, text });
  return !same;
}
const alertStaff = (tx: Tx, order: Pick<Order, "number">, message: string) => enqueue(tx, "staff-alert", { orderNumber: order.number, message });

/** Locks an order through one of its payments. The order always comes first, as everywhere else. */
async function lockByReference(tx: Tx, reference: string) {
  const [found] = await tx.select({ orderId: payments.orderId }).from(payments).where(eq(payments.reference, reference));
  if (!found) return null;
  const [order] = await tx.select().from(orders).where(eq(orders.id, found.orderId)).for("update");
  const [payment] = await tx.select().from(payments).where(eq(payments.reference, reference));
  return { order: order!, payment: payment! };
}

/** Records money the provider says it received. Safe to call any number of times. */
async function recordPaid(ctx: Context, reference: string, { amount, providerId, providerReference }: Receipt) {
  await ctx.db.transaction(async (tx) => {
    const found = await lockByReference(tx, reference);
    if (!found) return ctx.log.warn({ reference }, "Payment for an unknown reference");
    const { order, payment } = found;
    if (payment.status !== "started" && payment.status !== "failed") return;
    // The amount received is what counts, so a short payment can be refunded but does not pay for the order.
    await tx.update(payments).set({ status: "paid", amount, providerId, providerReference }).where(eq(payments.id, payment.id));
    if (amount < payment.amount) {
      await note(tx, order.id, `Flutterwave received ${naira(amount)} but ${naira(payment.amount)} was due. Refund it, or collect the rest.`);
      return alertStaff(tx, order, `was paid ${naira(amount)} when ${naira(payment.amount)} was due. Refund it, or collect the rest.`);
    }
    if (order.paymentStatus === "paid") {
      await note(tx, order.id, `Paid twice. Refund the extra ${naira(amount)}.`);
      return alertStaff(tx, order, `was paid twice. Refund the extra ${naira(amount)}.`);
    }
    await tx.update(orders).set({ paymentStatus: "paid", paidAt: new Date() }).where(eq(orders.id, order.id));
    if (order.status === "Cancelled") {
      await note(tx, order.id, "Payment arrived after this order was cancelled. Refund it, or reopen the order.");
      return alertStaff(tx, order, "was paid after it was cancelled. Refund it, or reopen the order.");
    }
    await note(tx, order.id, "Payment received");
    await enqueue(tx, "order-email", { orderId: order.id, about: "paid" });
    await enqueue(tx, "order-alert", { orderId: order.id });
  });
}

export async function handlePaymentEvent(ctx: Context, event: PaymentEvent) {
  if (!ctx.payments || event.type === "other") return;
  if (event.type === "payment") {
    // The Flutterwave account may also take payments that have nothing to do with this shop.
    const [payment] = await ctx.db.select().from(payments).where(eq(payments.reference, event.reference));
    if (payment?.status !== "started" && payment?.status !== "failed") return;
    const receipt = await ctx.payments.check(event.reference, event.transactionId);
    if (receipt) await recordPaid(ctx, event.reference, receipt);
    return;
  }
  const [payment] = await ctx.db.select().from(payments).where(eq(payments.providerReference, event.providerReference));
  if (payment?.status === "paid") await noteOutsideRefund(ctx, payment, event);
  else if (payment?.status === "refunding") await settleRefund(ctx, payment);
}

/** Staff can also refund on Flutterwave's own website, so keep the order in step with that. */
async function noteOutsideRefund(ctx: Context, payment: Payment, event: { id: string; providerReference: string }) {
  const refund = (await ctx.payments!.refunds(event)).find((r) => r.id === event.id);
  if (!refund || refund.state === "failed") return;
  const refundReference = `flutterwave-${refund.id}`;
  await ctx.db.transaction(async (tx) => {
    const { order, payment: now } = (await lockByReference(tx, payment.reference))!;
    if (now.status !== "paid") return;
    if (refund.amount < now.amount) return void await note(tx, order.id, `${naira(refund.amount)} of ${naira(now.amount)} was refunded in Flutterwave (${refund.id})`);
    await tx.update(payments).set({ status: "refunding", refundReference }).where(eq(payments.id, now.id));
    await syncPaymentStatus(tx, order.id);
    await note(tx, order.id, `Refund of ${naira(now.amount)} started in Flutterwave (${refund.id})`);
  });
  await settleRefund(ctx, { ...payment, refundReference });
}

export async function finishRefund(tx: Tx, order: Order, payment: Payment, staffId: string | null = null) {
  await tx.update(payments).set({ status: "refunded" }).where(eq(payments.id, payment.id));
  await syncPaymentStatus(tx, order.id);
  await tx.insert(orderEvents).values({ orderId: order.id, staffId, text: `Refund of ${naira(payment.amount)} completed` });
}

/** Asks the provider how our refund went, and records the answer. */
async function settleRefund(ctx: Context, payment: Payment) {
  if (!ctx.payments || !payment.refundReference || !payment.providerReference) return;
  const all = await ctx.payments.refunds({ providerReference: payment.providerReference });
  // We always refund the whole payment, so any full refund that has not failed is the one. An older failure is not.
  const found = all.find((r) => r.state !== "failed" && r.amount >= payment.amount) ?? all.find((r) => r.reference === payment.refundReference);
  const outcome = found?.state ?? "missing";
  if (outcome === "pending") return;
  await ctx.db.transaction(async (tx) => {
    const { order, payment: now } = (await lockByReference(tx, payment.reference))!;
    if (now.status !== "refunding" || now.refundReference !== payment.refundReference) return;
    if (outcome === "done") return finishRefund(tx, order, now);
    if (outcome === "attention") {
      if (await note(tx, order.id, "Flutterwave hasn’t confirmed this refund reached the customer. Check it in the Flutterwave dashboard, then mark it as finished.")) await alertStaff(tx, order, "has a refund that may not have reached the customer. Check it in the Flutterwave dashboard, then mark it as finished.");
      return;
    }
    if (outcome === "missing") {
      const [waiting] = await tx.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.kind, "refund"), isNull(jobs.failedAt), sql`${jobs.payload}->>'refundReference' = ${payment.refundReference}`));
      if (waiting) return;
    }
    // Back to paid, so staff can try again.
    await tx.update(payments).set({ status: "paid" }).where(eq(payments.id, now.id));
    await syncPaymentStatus(tx, order.id);
    await tx.insert(orderEvents).values({ orderId: order.id, text: "The refund didn’t go through. Check Flutterwave, then try again." });
    await alertStaff(tx, order, "could not be refunded. Check Flutterwave, then try again.");
  });
}

/** Follows up refunds whose webhook never came, so none stays unfinished for ever. */
export async function followUpRefunds(ctx: Context) {
  const open = await ctx.db.select().from(payments).where(eq(payments.status, "refunding")).orderBy(asc(payments.createdAt)).limit(100);
  for (const payment of open) {
    await settleRefund(ctx, payment).catch((error: unknown) => ctx.log.error({ err: error, reference: payment.reference }, "Could not check a refund"));
  }
}

/** Asks the provider about every open payment on an order, and records any that were paid. */
export async function checkStartedPayments(ctx: Context, orderId: string, transaction?: { reference: string; id: string }) {
  if (!ctx.payments) return;
  const open = await ctx.db.select().from(payments).where(and(eq(payments.orderId, orderId), eq(payments.status, "started"), eq(payments.provider, "flutterwave")));
  for (const { reference } of open) {
    const receipt = (transaction?.reference === reference ? await ctx.payments.check(reference, transaction.id) : null) ?? await ctx.payments.check(reference);
    if (receipt) await recordPaid(ctx, reference, receipt);
  }
}
