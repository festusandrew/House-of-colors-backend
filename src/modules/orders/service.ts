import { and, asc, eq, inArray, isNotNull, isNull, lt, ne, sql } from "drizzle-orm";
import type { Context } from "../../context.ts";
import type { Executor, Tx } from "../../db/client.ts";
import { customers, discounts, jobs, orderEvents, orderLines, orders, payments, products, variants, type orderStatuses, type Settings } from "../../db/schema.ts";
import { newOrderNumber, sha256 } from "../../lib/crypto.ts";
import { minutesFromNow } from "../../lib/dates.ts";
import { AppError, conflict, duplicateOf, invalid, notFound } from "../../lib/errors.ts";
import { findProducts, type ProductRow } from "../catalog/service.ts";
import { priceBag } from "../discounts/pricing.ts";
import { findCode } from "../discounts/service.ts";
import { enqueue } from "../jobs/queue.ts";
import { amountDue, checkStartedPayments, finishRefund, startPayment, syncPaymentStatus } from "../payments/service.ts";
import { deliveryQuote, getSettings } from "../settings/service.ts";

export type Order = typeof orders.$inferSelect;
export type OrderStatus = (typeof orderStatuses)[number];
export type BagLine = { key: string; size: string; quantity: number };

export const addEvent = (db: Executor, orderId: string, text: string, staffId: string | null = null) => db.insert(orderEvents).values({ orderId, text, staffId });

// ---- Pricing a bag ---------------------------------------------------------------

/** Adds up repeated lines, so splitting a size over two lines cannot dodge the limits. */
function mergeLines(lines: BagLine[]) {
  const merged = new Map<string, BagLine>();
  for (const line of lines) {
    const id = `${line.key}/${line.size}`;
    merged.set(id, { ...line, quantity: line.quantity + (merged.get(id)?.quantity ?? 0) });
  }
  return [...merged.values()];
}

/** Matches bag lines to live products, and says what is wrong with any that cannot be bought. */
function checkLines(rows: ProductRow[], bag: BagLine[], maxQuantity: number) {
  return bag.map((line) => {
    const product = rows.find((p) => p.key === line.key && p.status === "Live");
    const variant = product?.variants.find((v) => v.size === line.size);
    const problem = !product ? "This is no longer available."
      : !variant ? `${product.name} doesn’t come in ${line.size}.`
        : variant.stock === 0 ? `${product.name} in ${line.size} has sold out.`
          : variant.stock !== null && variant.stock < line.quantity ? `Only ${variant.stock} left of ${product.name} in ${line.size}.`
            : line.quantity > maxQuantity ? `You can buy up to ${maxQuantity} of one size.` : null;
    return { ...line, product, variant, problem };
  });
}

const toPriced = (lines: { product?: ProductRow | undefined; key: string; quantity: number }[]) =>
  lines.map(({ product, key, quantity }) => ({ key, quantity, price: product!.currentPrice, collections: product!.collections.map((c) => c.slug) }));

export type QuoteInput = { lines: BagLine[]; state: string; delivery: "standard" | "express"; code?: string | undefined; email?: string | undefined };

/** What the bag and checkout pages show. Problems are reported, not thrown, so the page can explain them. */
export async function quote(ctx: Context, input: QuoteInput) {
  const bag = mergeLines(input.lines);
  const [settings, rows] = await Promise.all([getSettings(ctx.db), findProducts(ctx.db, inArray(products.key, bag.map((l) => l.key)))]);
  const lines = checkLines(rows, bag, settings.maxQuantityPerLine);
  const buyable = lines.filter((l) => l.product && l.variant);
  const delivery = deliveryQuote(settings, input.delivery, input.state);
  let code = null;
  let codeProblem: string | null = null;
  if (input.code) {
    try { code = await findCode(ctx.db, input.code, input.email ? [input.email] : []); } catch (error) {
      if (!(error instanceof AppError)) throw error;
      codeProblem = error.message;
    }
  }
  const priced = priceBag(toPriced(buyable), buyable.length ? delivery.fee : 0, code);
  return {
    lines: lines.map((l) => ({
      key: l.key, size: l.size, quantity: l.quantity, problem: l.problem, name: l.product?.name ?? null,
      price: l.product?.currentPrice ?? null, fullPrice: l.product?.price ?? null,
    })),
    subtotal: priced.subtotal, discount: priced.discount, delivery, total: priced.total,
    code: input.code ? { name: input.code.trim().toUpperCase(), problem: codeProblem ?? priced.problem } : null,
    ready: lines.every((l) => !l.problem) && !codeProblem && !priced.problem,
  };
}

// ---- Placing an order --------------------------------------------------------------

export type PlaceOrderInput = QuoteInput & {
  customer: { firstName: string; lastName: string; email: string; phone: string };
  address: { line1: string; line2: string; city: string };
  payment: "card" | "transfer";
  expectedTotal: number;
  idempotencyKey: string;
};

export async function placeOrder(ctx: Context, input: PlaceOrderInput, signedIn: { id: string; email: string } | null) {
  if (input.payment === "card" && !ctx.payments) throw invalid("Card payment isn’t available yet. Please choose bank transfer.", { payment: "Choose bank transfer." });
  const requestHash = sha256(JSON.stringify([input, signedIn?.id ?? null]));

  // The same request sent twice, by a double click or a dropped connection, gets the first order back.
  const previous = async () => {
    const [order] = await ctx.db.select().from(orders).where(eq(orders.idempotencyKey, input.idempotencyKey));
    if (order && order.requestHash !== requestHash) throw conflict("This checkout was already used for another order. Reload the page and try again.");
    return order;
  };

  let order = await previous();
  if (!order) {
    try {
      order = await ctx.db.transaction((tx) => createOrder(ctx, tx, input, signedIn, requestHash));
    } catch (error) {
      // A twin of this request may have finished first, and even bought the last one. Then its order is the answer.
      if (!(error instanceof AppError) && duplicateOf(error) !== "orders_idempotency_key_unique") throw error;
      order = await previous();
      if (!order) throw error;
    }
  }
  return order;
}

async function createOrder(ctx: Context, tx: Tx, input: PlaceOrderInput, signedIn: { id: string; email: string } | null, requestHash: string) {
  const bag = mergeLines(input.lines);
  const settings = await getSettings(tx);
  const keys = bag.map((l) => l.key);

  // Lock the sizes being bought, always in the same order so two orders cannot block each other.
  await tx.select({ id: variants.id }).from(variants).innerJoin(products, eq(products.id, variants.productId))
    .where(inArray(products.key, keys)).orderBy(asc(variants.id)).for("update", { of: variants });
  const lines = checkLines(await findProducts(tx, inArray(products.key, keys)), bag, settings.maxQuantityPerLine);
  const problem = lines.find((l) => l.problem)?.problem;
  if (problem) throw conflict(problem, { lines: problem });

  const emails = [...new Set([input.customer.email, ...(signedIn ? [signedIn.email] : [])])];
  const code = input.code ? await findCode(tx, input.code, emails, true) : null;
  const delivery = deliveryQuote(settings, input.delivery, input.state);
  const priced = priceBag(toPriced(lines), delivery.fee, code);
  if (priced.problem) throw invalid(priced.problem, { code: priced.problem });
  if (priced.total !== input.expectedTotal) throw new AppError(409, "total_changed", "A price changed while you were checking out. Check the new total and try again.");

  const { firstName, lastName, email, phone } = input.customer;
  let customerId = signedIn?.id;
  if (!customerId) {
    // A guest may type a registered customer's address, so never change an account from here.
    const [row] = await tx.insert(customers).values({ email, firstName, lastName, phone })
      .onConflictDoUpdate({ target: customers.email, set: {
        firstName: sql`case when ${customers.passwordHash} is null then excluded.first_name else ${customers.firstName} end`,
        lastName: sql`case when ${customers.passwordHash} is null then excluded.last_name else ${customers.lastName} end`,
        phone: sql`case when ${customers.passwordHash} is null then excluded.phone else ${customers.phone} end`,
      } }).returning({ id: customers.id });
    customerId = row!.id;
  }

  const free = priced.total === 0;
  const [order] = await tx.insert(orders).values({
    number: newOrderNumber(), customerId, signedIn: Boolean(signedIn), email, firstName, lastName, phone,
    ...input.address, state: input.state,
    deliveryMethod: input.delivery, deliveryLabel: delivery.label, deliveryTime: delivery.time, deliveryFee: delivery.fee,
    paymentMethod: input.payment, paymentStatus: free ? "paid" : "pending", paidAt: free ? new Date() : null,
    paymentDueAt: ctx.payments && !free ? minutesFromNow(ctx.config.PAYMENT_WINDOW_MINUTES) : null,
    subtotal: priced.subtotal, discountId: code?.id ?? null, discountCode: code?.name ?? null, discountAmount: priced.discount, total: priced.total,
    idempotencyKey: input.idempotencyKey, requestHash,
  }).returning();

  await tx.insert(orderLines).values(lines.map(({ product, variant, quantity }, i) => ({
    orderId: order!.id, variantId: variant!.id, key: product!.key, name: product!.name, color: product!.color, colorHex: product!.colorHex,
    image: product!.gallery[0]!, size: variant!.size, quantity, price: product!.currentPrice, fullPrice: product!.price,
    discount: priced.perLine[i]!, stockTaken: variant!.stock !== null,
  })));
  await moveStock(tx, lines.filter((l) => l.variant!.stock !== null).map((l) => ({ variantId: l.variant!.id, quantity: l.quantity })), -1);
  if (code) await tx.update(discounts).set({ uses: sql`${discounts.uses} + 1` }).where(eq(discounts.id, code.id));
  await addEvent(tx, order!.id, "Order placed");
  // With online payment, the confirmation goes out once the money arrives.
  if (free || !ctx.payments) {
    await enqueue(tx, "order-email", { orderId: order!.id, about: "placed" });
    await enqueue(tx, "order-alert", { orderId: order!.id });
  }
  return order!;
}

async function moveStock(tx: Tx, moves: { variantId: string; quantity: number }[], direction: 1 | -1) {
  for (const { variantId, quantity } of moves) {
    await tx.update(variants).set({ stock: sql`${variants.stock} + ${quantity * direction}` }).where(and(eq(variants.id, variantId), isNotNull(variants.stock)));
  }
}

// ---- Changing an order ----------------------------------------------------------------

export async function lockOrder(tx: Tx, where: { number: string } | { id: string }) {
  const [order] = await tx.select().from(orders).where("number" in where ? eq(orders.number, where.number) : eq(orders.id, where.id)).for("update");
  if (!order) throw notFound("Order");
  return order;
}

/** Changes the status and everything that follows from it. `order` must be locked. */
export async function changeStatus(ctx: Context, tx: Tx, order: Order, status: OrderStatus, staffId: string | null, reason?: string) {
  if (order.status === status) return false;
  if (status !== "Cancelled" && status !== "Received" && order.paymentStatus !== "paid") {
    throw conflict(order.paymentStatus === "pending" ? `${order.number} hasn’t been paid for yet.` : `${order.number} has been refunded.`);
  }
  if (status === "Cancelled" || order.status === "Cancelled") await (status === "Cancelled" ? release(tx, order) : reclaim(tx, order));

  // An order brought back gets a fresh payment window, or it would be cancelled again at once.
  const paymentDueAt = order.status === "Cancelled" && ctx.payments && order.paymentStatus === "pending" ? minutesFromNow(ctx.config.PAYMENT_WINDOW_MINUTES) : order.paymentDueAt;
  await tx.update(orders).set({ status, paymentDueAt }).where(eq(orders.id, order.id));
  await addEvent(tx, order.id, `Status changed from ${order.status} to ${status}${reason ? `. ${reason}` : ""}`, staffId);
  if (status === "On its way" || status === "Cancelled") await enqueue(tx, "order-email", { orderId: order.id, about: status === "Cancelled" ? "cancelled" : "sent" });
  return true;
}

async function release(tx: Tx, order: Order) {
  const held = await tx.select().from(orderLines).where(and(eq(orderLines.orderId, order.id), eq(orderLines.stockTaken, true), isNotNull(orderLines.variantId))).orderBy(asc(orderLines.variantId));
  await moveStock(tx, held.map((l) => ({ variantId: l.variantId!, quantity: l.quantity })), 1);
  await tx.update(orderLines).set({ stockTaken: false }).where(eq(orderLines.orderId, order.id));
  if (order.discountId) await tx.update(discounts).set({ uses: sql`greatest(0, ${discounts.uses} - 1)` }).where(eq(discounts.id, order.discountId));
}

async function reclaim(tx: Tx, order: Order) {
  if (order.paymentStatus === "refunding" || order.paymentStatus === "refunded") throw conflict(`${order.number} has been refunded, so it can’t be reopened.`);
  const lines = await tx.select({ line: orderLines, variant: variants }).from(orderLines).innerJoin(variants, eq(variants.id, orderLines.variantId))
    .where(eq(orderLines.orderId, order.id)).orderBy(asc(variants.id)).for("update", { of: variants });
  const total = await tx.$count(orderLines, eq(orderLines.orderId, order.id));
  if (lines.length < total) throw conflict(`${order.number} can’t be reopened because a size in it has been removed.`);
  const tracked = lines.filter(({ variant }) => variant.stock !== null);
  const short = tracked.find(({ line, variant }) => variant.stock! < line.quantity);
  if (short) throw conflict(`${order.number} can’t be reopened. Only ${short.variant.stock} left of ${short.line.name} in ${short.line.size}.`);
  if (order.discountId) {
    const [code] = await tx.select().from(discounts).where(eq(discounts.id, order.discountId)).for("update");
    if (code!.usageLimit > 0 && code!.uses >= code!.usageLimit) throw conflict(`${order.number} can’t be reopened because ${code!.name} has been used up. Raise its limit first.`);
    const again = code!.oncePerCustomer && (await tx.$count(orders, and(eq(orders.discountId, code!.id), eq(orders.email, order.email), ne(orders.status, "Cancelled")))) > 0;
    if (again) throw conflict(`${order.number} can’t be reopened because this customer has used ${code!.name} on another order.`);
  }
  await moveStock(tx, tracked.map(({ line }) => ({ variantId: line.variantId!, quantity: line.quantity })), -1);
  if (tracked.length) await tx.update(orderLines).set({ stockTaken: true }).where(inArray(orderLines.id, tracked.map(({ line }) => line.id)));
  if (order.discountId) await tx.update(discounts).set({ uses: sql`${discounts.uses} + 1` }).where(eq(discounts.id, order.discountId));
}

/** Cancels orders whose payment never came, so their stock can be sold. Called every minute. */
export async function expireUnpaidOrders(ctx: Context) {
  const due = await ctx.db.select({ id: orders.id }).from(orders)
    .where(and(eq(orders.paymentStatus, "pending"), sql`${orders.status} <> 'Cancelled'`, lt(orders.paymentDueAt, new Date()))).orderBy(asc(orders.paymentDueAt)).limit(50);
  for (const { id } of due) {
    // Moving the time forward claims the order from other servers, and brings it back later if this fails.
    const retryAt = minutesFromNow(5);
    const claimed = await ctx.db.update(orders).set({ paymentDueAt: retryAt }).where(and(eq(orders.id, id), lt(orders.paymentDueAt, new Date()))).returning({ id: orders.id });
    if (!claimed.length) continue;
    try {
      // The payment may have gone through without its webhook reaching us.
      await checkStartedPayments(ctx, id);
      await ctx.db.transaction(async (tx) => {
        const order = await lockOrder(tx, { id });
        // A different time means staff reopened it meanwhile.
        if (order.paymentStatus === "pending" && order.paymentDueAt?.getTime() === retryAt.getTime()) await changeStatus(ctx, tx, order, "Cancelled", null, "Payment wasn’t received in time");
      });
    } catch (error) {
      ctx.log.error({ err: error, orderId: id }, "Could not check an unpaid order");
    }
  }
  return due.length;
}

// ---- Reading orders ----------------------------------------------------------------------

/** The shape the website uses for an order. */
export async function orderViews(ctx: Context, db: Executor, rows: Order[]) {
  const ids = rows.map((o) => o.id);
  const lines = ids.length ? await db.select().from(orderLines).where(inArray(orderLines.orderId, ids)).orderBy(asc(orderLines.id)) : [];
  return rows.map((o) => ({
    id: o.number, placedAt: o.placedAt, status: o.status,
    lines: lines.filter((l) => l.orderId === o.id).map((l) => ({
      key: l.key, size: l.size, quantity: l.quantity, name: l.name, price: l.price, fullPrice: l.fullPrice, color: l.color, colorHex: l.colorHex, image: ctx.storage.url(l.image),
    })),
    customer: { firstName: o.firstName, lastName: o.lastName, email: o.email, phone: o.phone },
    address: { line1: o.line1, line2: o.line2, city: o.city, state: o.state },
    delivery: { method: o.deliveryMethod, label: o.deliveryLabel, time: o.deliveryTime, fee: o.deliveryFee },
    payment: o.paymentMethod, paymentStatus: o.paymentStatus, paidAt: o.paidAt, paymentDueAt: o.paymentStatus === "pending" ? o.paymentDueAt : null,
    subtotal: o.subtotal, discount: o.discountCode ? { code: o.discountCode, amount: o.discountAmount } : null, total: o.total,
  }));
}

/** An order for someone who knows both its number and its email. */
export async function findOrderByEmail(db: Executor, number: string, email: string) {
  const [order] = await db.select().from(orders).where(and(eq(orders.number, number), eq(orders.email, email)));
  if (!order) throw new AppError(404, "not_found", "We can’t find an order with that number and email.");
  return order;
}

/** What the shopper should do next to pay. */
export async function paymentStep(ctx: Context, order: Order, settings?: Settings) {
  if (order.paymentStatus !== "pending" || order.status === "Cancelled") return null;
  if (ctx.payments) return { kind: "online" as const, url: await startPayment(ctx, order) };
  return { kind: "bank-transfer" as const, details: (settings ?? (await getSettings(ctx.db))).bankDetails, amount: order.total, reference: order.number };
}

/** Orders shown in an account. Guest orders only appear once the email address is confirmed. */
export const accountOrders = (customer: { id: string; emailVerifiedAt: Date | null }) =>
  and(eq(orders.customerId, customer.id), customer.emailVerifiedAt ? undefined : eq(orders.signedIn, true));

// ---- Payments recorded by staff -------------------------------------------------------------

export async function markPaid(ctx: Context, tx: Tx, order: Order, staffId: string) {
  if (order.status === "Cancelled") throw conflict(`${order.number} is cancelled. Reopen it before recording a payment.`);
  if (order.paymentStatus !== "pending") throw conflict(`${order.number} is already ${order.paymentStatus === "paid" ? "paid" : "refunded"}.`);
  const [count, due] = [await tx.$count(payments, eq(payments.orderId, order.id)), await amountDue(tx, order)];
  await tx.insert(payments).values({ orderId: order.id, provider: "manual", reference: `${order.number}-manual-${count + 1}`, amount: due, status: "paid" });
  await tx.update(orders).set({ paymentStatus: "paid", paidAt: new Date() }).where(eq(orders.id, order.id));
  await addEvent(tx, order.id, "Payment recorded by hand", staffId);
  await enqueue(tx, "order-email", { orderId: order.id, about: "paid" });
}

/** Sends one payment back in full. Manual payments are only recorded, because staff send those themselves. */
export async function refund(tx: Tx, order: Order, paymentId: string | undefined, staffId: string) {
  const paid = await tx.select().from(payments).where(and(eq(payments.orderId, order.id), eq(payments.status, "paid"), paymentId ? eq(payments.id, paymentId) : undefined));
  if (!paid.length) throw conflict("There is no payment to refund on this order.");
  if (paid.length > 1) throw conflict("This order was paid more than once. Choose which payment to refund.");
  const payment = paid[0]!;
  const online = payment.provider === "flutterwave";
  const refundReference = online ? `refund-${crypto.randomUUID()}` : null;
  await tx.update(payments).set({ status: online ? "refunding" : "refunded", refundReference }).where(eq(payments.id, payment.id));
  await syncPaymentStatus(tx, order.id);
  await addEvent(tx, order.id, online ? `Refund of ₦${payment.amount.toLocaleString("en-NG")} started` : `Refund of ₦${payment.amount.toLocaleString("en-NG")} recorded. Send the money by bank transfer.`, staffId);
  if (refundReference) await enqueue(tx, "refund", { paymentId: payment.id, refundReference });
  return payment;
}


/** For a refund the provider never confirms by itself. Staff check it on the provider's website first. */
export async function markRefunded(tx: Tx, order: Order, paymentId: string, staffId: string) {
  const [payment] = await tx.select().from(payments).where(and(eq(payments.id, paymentId), eq(payments.orderId, order.id), eq(payments.status, "refunding")));
  if (!payment) throw conflict("This refund is no longer waiting. Reload the page.");
  const [unsent] = await tx.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.kind, "refund"), isNull(jobs.failedAt), sql`${jobs.payload}->>'refundReference' = ${payment.refundReference}`));
  if (unsent) throw conflict("This refund hasn’t been sent to Flutterwave yet. Try again in a few minutes.");
  await finishRefund(tx, order, payment, staffId);
  return payment;
}
