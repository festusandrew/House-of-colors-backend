import { and, eq, isNotNull, isNull } from "drizzle-orm";
import type { Context } from "../../context.ts";
import { customers, linkTokens, messages, orderLines, orders, payments, staff, subscribers } from "../../db/schema.ts";
import { hashToken, newToken } from "../../lib/crypto.ts";
import { minutesFromNow } from "../../lib/dates.ts";
import { getSettings } from "../settings/service.ts";
import type { Jobs } from "./queue.ts";

const naira = (amount: number) => `₦${amount.toLocaleString("en-NG")}`;
const signOff = "House of Colors";

/**
 * Makes a one-time link. The token goes after a #, which browsers never send to
 * servers, so it stays out of logs. It is created here, at sending time, so the
 * database only ever holds its hash.
 */
async function link(ctx: Context, page: string, purpose: typeof linkTokens.$inferInsert.purpose, owner: { customerId: string } | { staffId: string }, minutes: number) {
  const token = newToken();
  await ctx.db.insert(linkTokens).values({ tokenHash: hashToken(token), purpose, ...owner, expiresAt: minutesFromNow(minutes) });
  return `${ctx.config.SITE_URL}${page}#token=${token}`;
}

/** Everyone who runs the store, by the address they sign in with. */
const owners = async (ctx: Context) => (await ctx.db.select({ email: staff.email }).from(staff).where(and(eq(staff.role, "owner"), isNull(staff.disabledAt), isNotNull(staff.passwordHash)))).map((o) => o.email);

/** What was bought and what it comes to. */
const summaryOf = (order: typeof orders.$inferSelect, lines: (typeof orderLines.$inferSelect)[]) => [
  ...lines.map((l) => `${l.quantity} × ${l.name}, ${l.size}: ${naira(l.price * l.quantity)}`), "",
  `Subtotal: ${naira(order.subtotal)}`,
  ...(order.discountCode ? [`${order.discountCode}: −${naira(order.discountAmount)}`] : []),
  `${order.deliveryLabel} delivery: ${naira(order.deliveryFee)}`, `Total: ${naira(order.total)}`,
].join("\n");
const addressOf = (order: typeof orders.$inferSelect) => [order.line1, order.line2, `${order.city}, ${order.state}`].filter(Boolean).join("\n");
const linesOf = (ctx: Context, orderId: string) => ctx.db.select().from(orderLines).where(eq(orderLines.orderId, orderId)).orderBy(orderLines.id);

export const handlers: { [K in keyof Jobs]: (ctx: Context, payload: Jobs[K]) => Promise<void> } = {
  async "order-email"(ctx, { orderId, about }) {
    const [order] = await ctx.db.select().from(orders).where(eq(orders.id, orderId));
    if (!order) return;
    // Already paid or cancelled by the time this runs: that change sends its own email.
    if (about === "placed" && order.total > 0 && (order.paymentStatus !== "pending" || order.status === "Cancelled")) return;
    const [lines, settings] = await Promise.all([linesOf(ctx, orderId), getSettings(ctx.db)]);
    const summary = summaryOf(order, lines), address = addressOf(order);
    const track = `Track your order at ${ctx.config.SITE_URL}/track-order`;
    const pay = settings.bankDetails
      ? `Please transfer ${naira(order.total)} to:\n\n${settings.bankDetails}\n\nUse ${order.number} as the reference. We’ll pack your order once the payment arrives.`
      : "We’ll be in touch with how to pay by bank transfer. We’ll pack your order once the payment arrives.";
    const [subject, body] = {
      placed: order.paymentStatus === "paid" ? [`Order ${order.number} confirmed`, `Thank you for your order.\n\n${summary}\n\nDelivering to:\n${address}`] : [`Order ${order.number} received`, `Thank you for your order.\n\n${pay}\n\n${summary}`],
      paid: [`Order ${order.number} confirmed`, `We’ve received your payment. Thank you.\n\n${summary}\n\nDelivering to:\n${address}\n\nDelivery time: ${order.deliveryTime}`],
      sent: [`Order ${order.number} is on its way`, `Your order has left us and is heading to:\n\n${address}`],
      cancelled: [`Order ${order.number} is cancelled`, `Your order has been cancelled.${order.paymentStatus === "paid" ? " We’ll refund what you paid." : ""}`],
    }[about] as [string, string];
    const help = settings.supportEmail ? `\nQuestions? Email ${settings.supportEmail}.` : "";
    await ctx.mailer.send({ to: order.email, subject, text: `Hi ${order.firstName},\n\n${body}\n\n${track}${help}\n\n${signOff}` });
  },

  async "order-alert"(ctx, { orderId }) {
    const [order] = await ctx.db.select().from(orders).where(eq(orders.id, orderId));
    if (!order) return;
    const { orderEmails } = await getSettings(ctx.db);
    const to = orderEmails.length ? orderEmails : await owners(ctx);
    if (!to.length) return ctx.log.warn(`Nobody to tell about order ${order.number}`);
    const paid = order.paymentStatus === "paid";
    const next = order.status === "Cancelled" ? "It has been cancelled since."
      : paid ? "It’s paid for, so it can be packed."
      : "It isn’t paid for yet. When the transfer reaches your bank account, open the order and mark it as paid.";
    const customer = [`${order.firstName} ${order.lastName}`, order.phone, order.email].join("\n");
    await ctx.mailer.send({ to, subject: `New order ${order.number}: ${naira(order.total)}${paid ? ", paid" : ""}`,
      text: `Someone just bought from the store.\n\n${next}\n\n${summaryOf(order, await linesOf(ctx, orderId))}\n\nCustomer:\n${customer}\n\nDelivering to:\n${addressOf(order)}\n\nOpen the order: ${ctx.config.SITE_URL}/admin/orders/${order.number}` });
  },

  async "staff-alert"(ctx, { orderNumber, message }) {
    const { supportEmail } = await getSettings(ctx.db);
    const to = supportEmail ?? await owners(ctx);
    if (!to.length) return ctx.log.warn(`Order ${orderNumber} ${message}`);
    await ctx.mailer.send({ to, subject: `Check order ${orderNumber}`, text: `Order ${orderNumber} ${message}\n\n${ctx.config.SITE_URL}/admin/orders/${orderNumber}` });
  },

  async refund(ctx, { paymentId, refundReference }) {
    const [payment] = await ctx.db.select().from(payments).where(eq(payments.id, paymentId));
    if (payment?.status !== "refunding" || payment.refundReference !== refundReference) return;
    if (!ctx.payments) throw new Error("No payment provider is set up");
    const { amount, providerId, providerReference } = payment;
    if (!providerId || !providerReference) throw new Error(`Payment ${payment.reference} has no Flutterwave transaction`);
    await ctx.payments.refund({ amount, providerId, providerReference, refundReference });
  },

  async "customer-link"(ctx, { email, purpose }) {
    const [customer] = await ctx.db.select().from(customers).where(eq(customers.email, email));
    if (!customer?.passwordHash) return;
    if (purpose === "verify-email") {
      if (customer.emailVerifiedAt) return;
      const url = await link(ctx, "/account/verify", purpose, { customerId: customer.id }, 1440);
      return ctx.mailer.send({ to: email, subject: "Welcome to House of Colors. Confirm your email address", text: `Hi ${customer.firstName},\n\nWelcome to House of Colors. Your account is ready.\n\nConfirm this is your email address to see all your orders in one place:\n\n${url}\n\nThe link works for 24 hours. If you didn’t make an account, ignore this email.\n\n${signOff}` });
    }
    const url = await link(ctx, "/account/reset", purpose, { customerId: customer.id }, 60);
    return ctx.mailer.send({ to: email, subject: "Reset your password", text: `Hi ${customer.firstName},\n\nChoose a new password here:\n\n${url}\n\nThe link works for one hour. If you didn’t ask for this, ignore this email and your password stays the same.\n\n${signOff}` });
  },

  async "staff-link"(ctx, { email, purpose }) {
    const [member] = await ctx.db.select().from(staff).where(and(eq(staff.email, email), isNull(staff.disabledAt)));
    if (!member) return;
    const url = await link(ctx, "/admin/set-password", "staff-password", { staffId: member.id }, purpose === "invite" ? 4320 : 60);
    await ctx.mailer.send({ to: email, ...(purpose === "invite"
      ? { subject: "You’ve been invited to the House of Colors admin", text: `Hi ${member.name},\n\nChoose a password to get started:\n\n${url}\n\nThe link works for three days.\n\n${signOff}` }
      : { subject: "Reset your admin password", text: `Hi ${member.name},\n\nChoose a new password here:\n\n${url}\n\nThe link works for one hour. If you didn’t ask for this, tell the store owner.\n\n${signOff}` }) });
  },

  async "newsletter-confirm"(ctx, { email }) {
    const [row] = await ctx.db.select().from(subscribers).where(eq(subscribers.email, email));
    if (!row || row.confirmedAt) return;
    await ctx.mailer.send({ to: email, subject: "Confirm you’d like our emails", text: `Confirm here to hear about new drops and stories:\n\n${ctx.config.SITE_URL}/newsletter/confirm#token=${row.token}\n\nIf you didn’t sign up, ignore this email.\n\n${signOff}` });
  },

  async "contact-message"(ctx, { messageId }) {
    const { supportEmail } = await getSettings(ctx.db);
    const [m] = await ctx.db.select().from(messages).where(eq(messages.id, messageId));
    const to = supportEmail ?? await owners(ctx);
    if (!m || !to.length) return;
    await ctx.mailer.send({ to, subject: "New message from the website", text: `From: ${m.name} <${m.email}>\n${m.orderNumber ? `Order: ${m.orderNumber}\n` : ""}\n${m.message}` });
  },
};
