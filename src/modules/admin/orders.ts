import { and, asc, desc, eq, gte, ilike, inArray, lt, or, sql, type SQL } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { Readable } from "node:stream";
import { z } from "zod";
import type { Context } from "../../context.ts";
import { orderEvents, orders, orderStatuses, payments, paymentStatuses, staff } from "../../db/schema.ts";
import { csvRow } from "../../lib/csv.ts";
import { TIME_ZONE, today } from "../../lib/dates.ts";
import { AppError, invalid, notFound } from "../../lib/errors.ts";
import { day, escapeLike, list, orderNumber, pageInfo, paging } from "../../lib/schemas.ts";
import { addEvent, changeStatus, lockOrder, markPaid, markRefunded, orderViews, refund, type Order } from "../orders/service.ts";
import { audit } from "./audit.ts";

const view = { config: { permission: "orders" as const } };
const money = { config: { permission: "payments" as const } };
const tags = ["Admin: orders"];
const params = z.object({ number: orderNumber });

const filters = {
  q: z.string().trim().max(100).optional(), status: list(z.enum(orderStatuses)), payment: list(z.enum(paymentStatuses)),
  from: day.optional(), to: day.optional(),
};
export const orderSearch = (q: string): SQL | undefined => {
  const like = `%${escapeLike(q)}%`;
  return or(ilike(orders.number, like), ilike(orders.email, like), sql`${orders.firstName} || ' ' || ${orders.lastName} ilike ${like}`);
};
const matching = (f: { q?: string | undefined; status: Order["status"][]; payment: Order["paymentStatus"][]; from?: string | undefined; to?: string | undefined }) => and(
  f.q ? orderSearch(f.q) : undefined, f.status.length ? inArray(orders.status, f.status) : undefined, f.payment.length ? inArray(orders.paymentStatus, f.payment) : undefined,
  f.from ? gte(orders.placedAt, sql`(${f.from}::date)::timestamp at time zone ${TIME_ZONE}`) : undefined,
  f.to ? lt(orders.placedAt, sql`(${f.to}::date + 1)::timestamp at time zone ${TIME_ZONE}`) : undefined,
);

export const adminOrderRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  const full = async (number: string) => {
    const [order] = await ctx.db.select().from(orders).where(eq(orders.number, number));
    if (!order) throw notFound("Order");
    const [views, events, paid] = await Promise.all([
      orderViews(ctx, ctx.db, [order]),
      ctx.db.select({ at: orderEvents.at, text: orderEvents.text, by: staff.name }).from(orderEvents).leftJoin(staff, eq(staff.id, orderEvents.staffId)).where(eq(orderEvents.orderId, order.id)).orderBy(desc(orderEvents.id)),
      ctx.db.select({ id: payments.id, provider: payments.provider, reference: payments.reference, amount: payments.amount, status: payments.status, createdAt: payments.createdAt }).from(payments).where(eq(payments.orderId, order.id)).orderBy(asc(payments.createdAt)),
    ]);
    return { ...views[0]!, customerId: order.customerId, note: order.staffNote, log: events, payments: paid };
  };

  app.get("/orders", { ...view, schema: { tags, summary: "Search and filter orders", querystring: z.object({ ...paging, ...filters, sort: z.enum(["newest", "oldest", "total-asc", "total-desc"]).default("newest") }) } }, async ({ query }) => {
    const where = matching(query);
    const order = { newest: desc(orders.placedAt), oldest: asc(orders.placedAt), "total-asc": asc(orders.total), "total-desc": desc(orders.total) }[query.sort];
    const [rows, total, counts] = await Promise.all([
      ctx.db.select().from(orders).where(where).orderBy(order, asc(orders.id)).limit(query.limit).offset((query.page - 1) * query.limit),
      ctx.db.$count(orders, where),
      ctx.db.select({ status: orders.status, count: sql<number>`count(*)::int` }).from(orders).where(matching({ ...query, status: [] })).groupBy(orders.status),
    ]);
    return { data: await orderViews(ctx, ctx.db, rows), page: pageInfo(query.page, query.limit, total), counts: Object.fromEntries(orderStatuses.map((s) => [s, counts.find((c) => c.status === s)?.count ?? 0])) };
  });

  app.get("/orders.csv", { ...view, schema: { tags, summary: "Download matching orders", querystring: z.object(filters) } }, async (request, reply) => {
    const where = matching(request.query);
    await audit(ctx.db, request.staff, "exported", "orders");
    // Read in batches, so a long history never has to fit in memory.
    async function* rows() {
      yield "\uFEFF" + csvRow(["Order", "Placed", "Status", "Payment", "Name", "Email", "Phone", "Address", "City", "State", "Items", "Subtotal", "Discount", "Code", "Delivery", "Total"]);
      let after: Order | undefined;
      for (;;) {
        const batch: Order[] = await ctx.db.select().from(orders)
          .where(and(where, after ? sql`(${orders.placedAt}, ${orders.id}) < (select placed_at, id from orders where id = ${after.id})` : undefined)).orderBy(desc(orders.placedAt), desc(orders.id)).limit(500);
        for (const o of await orderViews(ctx, ctx.db, batch)) {
          yield csvRow([o.id, o.placedAt.toISOString(), o.status, o.paymentStatus, `${o.customer.firstName} ${o.customer.lastName}`, o.customer.email, o.customer.phone,
            [o.address.line1, o.address.line2].filter(Boolean).join(", "), o.address.city, o.address.state, o.lines.map((l) => `${l.quantity} x ${l.name} ${l.size}`).join("; "),
            o.subtotal, o.discount?.amount ?? 0, o.discount?.code ?? "", o.delivery.fee, o.total]);
        }
        if (batch.length < 500) return;
        after = batch.at(-1);
      }
    }
    return reply.header("Content-Type", "text/csv; charset=utf-8").header("Content-Disposition", `attachment; filename="orders-${today()}.csv"`).send(Readable.from(rows()));
  });

  app.get("/orders/:number", { ...view, schema: { tags, summary: "One order with its history and payments", params } }, async ({ params }) => ({ data: { order: await full(params.number) } }));

  app.patch("/orders/:number", { ...view, schema: { tags, summary: "Change the status or the staff note", params, body: z.object({ status: z.enum(orderStatuses).optional(), note: z.string().trim().max(2000).optional() }) } }, async (request) => {
    const { status, note } = request.body;
    await ctx.db.transaction(async (tx) => {
      const order = await lockOrder(tx, request.params);
      if (status && await changeStatus(ctx, tx, order, status, request.staff.id)) await audit(tx, request.staff, "changed order status", order.number, { from: order.status, to: status });
      if (note !== undefined && note !== order.staffNote) {
        await tx.update(orders).set({ staffNote: note }).where(eq(orders.id, order.id));
        await addEvent(tx, order.id, note ? "Note updated" : "Note removed", request.staff.id);
      }
    });
    return { data: { order: await full(request.params.number) } };
  });

  app.post("/orders/status", { ...view, schema: { tags, summary: "Change several orders at once", body: z.object({ numbers: z.array(orderNumber).min(1, "Choose at least one order.").max(100), status: z.enum(orderStatuses) }) } }, async (request) => {
    const { numbers, status } = request.body;
    const failed: { number: string; message: string }[] = [];
    let changed = 0;
    // One at a time, so one order that cannot change does not stop the rest.
    for (const number of new Set(numbers)) {
      try {
        await ctx.db.transaction(async (tx) => {
          const order = await lockOrder(tx, { number });
          if (!(await changeStatus(ctx, tx, order, status, request.staff.id))) return;
          await audit(tx, request.staff, "changed order status", number, { from: order.status, to: status });
          changed++;
        });
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        failed.push({ number, message: error.message });
      }
    }
    return { data: { changed, failed } };
  });

  app.post("/orders/:number/paid", { ...money, schema: { tags, summary: "Record a bank transfer you have received", params } }, async (request) => {
    await ctx.db.transaction(async (tx) => {
      const order = await lockOrder(tx, request.params);
      await markPaid(ctx, tx, order, request.staff.id);
      await audit(tx, request.staff, "recorded a payment", order.number, { amount: order.total });
    });
    return { data: { order: await full(request.params.number) } };
  });

  app.post("/orders/:number/refund", { ...money, schema: { tags, summary: "Refund a payment in full", params, body: z.object({ paymentId: z.uuid().optional(), amount: z.number().int().describe("The amount shown to the staff member, as a check") }) } }, async (request) => {
    await ctx.db.transaction(async (tx) => {
      const order = await lockOrder(tx, request.params);
      const payment = await refund(tx, order, request.body.paymentId, request.staff.id);
      if (payment.amount !== request.body.amount) throw invalid(`The payment was ₦${payment.amount.toLocaleString("en-NG")}. Reload the page and try again.`);
      await audit(tx, request.staff, "refunded", order.number, { amount: payment.amount, reference: payment.reference });
    });
    return { data: { order: await full(request.params.number) } };
  });

  app.post("/orders/:number/refunded", { ...money, schema: { tags, summary: "Finish a refund you have checked with the payment provider", params, body: z.object({ paymentId: z.uuid() }) } }, async (request) => {
    await ctx.db.transaction(async (tx) => {
      const order = await lockOrder(tx, request.params);
      const payment = await markRefunded(tx, order, request.body.paymentId, request.staff.id);
      await audit(tx, request.staff, "finished a refund", order.number, { amount: payment.amount, reference: payment.reference });
    });
    return { data: { order: await full(request.params.number) } };
  });
};
