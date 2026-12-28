import { eq } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Context } from "../../context.ts";
import { orders, payments } from "../../db/schema.ts";
import { AppError, notFound } from "../../lib/errors.ts";
import { email, naira, nigerianStates, optionalText, orderNumber, phone, slug, text } from "../../lib/schemas.ts";
import { currentCustomer } from "../../lib/sessions.ts";
import { checkStartedPayments, handlePaymentEvent } from "../payments/service.ts";
import { findOrderByEmail, orderViews, paymentStep, placeOrder, quote, type Order } from "./service.ts";

const bag = {
  lines: z.array(z.object({ key: slug, size: z.string().min(1).max(10), quantity: z.number().int().min(1).max(100) })).min(1, "Your bag is empty.").max(50),
  state: z.enum(nigerianStates, { error: "Choose a state." }),
  delivery: z.enum(["standard", "express"]),
  code: z.string().trim().max(40).optional().transform((v) => v || undefined),
};
const limit = (max: number) => ({ config: { rateLimit: { max, timeWindow: "1 minute" } } });

export const orderRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  app.post("/checkout/quote", { ...limit(60), schema: { tags: ["Checkout"], summary: "Price a bag, with delivery and a discount code", body: z.object({ ...bag, email: email.optional() }) } },
    async ({ body }) => ({ data: await quote(ctx, body) }));

  /** The payment service being down must not lose the order, so say so and let the shopper try again. */
  const withPayment = async (order: Order) => {
    let payment = null;
    let paymentProblem: string | null = null;
    try { payment = await paymentStep(ctx, order); } catch (error) {
      if (!(error instanceof AppError)) throw error;
      ctx.log.error({ err: error, order: order.number }, "Could not start a payment");
      paymentProblem = error.message;
    }
    return { data: { order: (await orderViews(ctx, ctx.db, [order]))[0], payment, paymentProblem } };
  };

  app.post("/orders", { ...limit(10), schema: { tags: ["Checkout"], summary: "Place an order", body: z.object({
    ...bag,
    customer: z.object({ firstName: text("Enter your first name.", 80), lastName: text("Enter your last name.", 80), email, phone }),
    address: z.object({ line1: text("Enter your street address."), line2: optionalText(), city: text("Enter your city or town.", 100) }),
    payment: z.enum(["card", "transfer"], { error: "Choose how to pay." }),
    expectedTotal: naira.describe("The total the shopper saw. The order is refused if the real one is different."),
    idempotencyKey: z.uuid().describe("Made once per checkout by the website. Sending it again returns the same order."),
  }) } }, async (request, reply) => {
    const me = await currentCustomer(ctx, request);
    const order = await placeOrder(ctx, request.body, me);
    return reply.code(201).send(await withPayment(order));
  });

  // POST, so an email address never ends up in a web address or a log.
  const lookup = z.object({ number: orderNumber, email });
  app.post("/orders/track", { ...limit(10), schema: { tags: ["Checkout"], summary: "Look up an order by number and email", body: lookup } }, async ({ body }) => {
    const order = await findOrderByEmail(ctx.db, body.number, body.email);
    return { data: { order: (await orderViews(ctx, ctx.db, [order]))[0] } };
  });
  app.post("/orders/pay", { ...limit(10), schema: { tags: ["Checkout"], summary: "Get the payment page for an unpaid order", body: lookup } },
    async ({ body }) => withPayment(await findOrderByEmail(ctx.db, body.number, body.email)));

  app.post("/payments/confirm", { ...limit(30), schema: { tags: ["Checkout"], summary: "Check a payment after coming back from the payment page", body: z.object({ reference: z.string().min(1).max(100), transactionId: z.string().regex(/^\d{1,20}$/).optional().describe("The provider's number for it, from the address it sent the shopper back to") }) } }, async ({ body }) => {
    const find = () => ctx.db.select({ orderId: orders.id, number: orders.number, paymentStatus: orders.paymentStatus, status: orders.status })
      .from(payments).innerJoin(orders, eq(orders.id, payments.orderId)).where(eq(payments.reference, body.reference));
    let [found] = await find();
    if (!found) throw notFound("Payment");
    if (found.paymentStatus === "pending") {
      await checkStartedPayments(ctx, found.orderId, body.transactionId ? { reference: body.reference, id: body.transactionId } : undefined);
      [found] = await find();
    }
    return { data: { id: found!.number, paymentStatus: found!.paymentStatus, status: found!.status } };
  });

  await app.register(async (webhooks) => {
    // A provider may sign the exact bytes sent, so this route sees the body untouched.
    webhooks.removeAllContentTypeParsers();
    webhooks.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
    webhooks.post("/webhooks/flutterwave", { config: { rateLimit: false, fromAnywhere: true }, schema: { hide: true } }, async (request, reply) => {
      const event = ctx.payments && Buffer.isBuffer(request.body) ? ctx.payments.readWebhook(request.body, request.headers) : null;
      if (!event) return reply.code(401).send({ message: "Bad signature.", code: "bad_signature" });
      // An error here answers 500, and Flutterwave sends the event again later.
      await handlePaymentEvent(ctx, event);
      return { data: null };
    });
  });
};
