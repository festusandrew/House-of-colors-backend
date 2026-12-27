import { and, desc, eq, ilike, or, sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Context } from "../../context.ts";
import { customers, orders } from "../../db/schema.ts";
import { csvRow } from "../../lib/csv.ts";
import { today } from "../../lib/dates.ts";
import { notFound } from "../../lib/errors.ts";
import { escapeLike, pageInfo, paging } from "../../lib/schemas.ts";
import { orderViews } from "../orders/service.ts";
import { audit } from "./audit.ts";

const access = { config: { permission: "customers" as const } };
const tags = ["Admin: customers"];

export const customerSearch = (q: string) => {
  const like = `%${escapeLike(q)}%`;
  return or(ilike(customers.email, like), ilike(customers.phone, like), sql`${customers.firstName} || ' ' || ${customers.lastName} ilike ${like}`);
};

export const adminCustomerRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  // Spending only counts money kept: paid, and not cancelled or refunded.
  const spent = sql<number>`coalesce(sum(${orders.total}) filter (where ${orders.paymentStatus} = 'paid' and ${orders.status} <> 'Cancelled'), 0)::bigint`.mapWith(Number);
  const count = sql<number>`count(${orders.id})::int`;
  const last = sql`max(${orders.placedAt})`.mapWith(orders.placedAt);
  const select = (where = sql`true`) => ctx.db.select({
    id: customers.id, name: sql<string>`${customers.firstName} || ' ' || ${customers.lastName}`, email: customers.email, phone: customers.phone,
    hasAccount: sql<boolean>`${customers.passwordHash} is not null`, orders: count, spent, first: sql`min(${orders.placedAt})`.mapWith(orders.placedAt), last,
    place: sql<string | null>`(array_agg(${orders.city} || ', ' || ${orders.state} order by ${orders.placedAt} desc))[1]`,
  }).from(customers).innerJoin(orders, eq(orders.customerId, customers.id)).where(where).groupBy(customers.id);

  app.get("/customers", { ...access, schema: { tags, summary: "Everyone who has ordered", querystring: z.object({ ...paging, q: z.string().trim().max(100).optional(), sort: z.enum(["recent", "spent", "orders"]).default("recent") }) } }, async ({ query }) => {
    const search = query.q ? customerSearch(query.q) : undefined;
    const [rows, [total]] = await Promise.all([
      select(search).orderBy(desc({ recent: last, spent, orders: count }[query.sort]), customers.id).limit(query.limit).offset((query.page - 1) * query.limit),
      ctx.db.select({ n: sql<number>`count(*)::int` }).from(customers).where(and(search, sql`exists (select 1 from orders o where o.customer_id = ${customers.id})`)),
    ]);
    return { data: rows, page: pageInfo(query.page, query.limit, total!.n) };
  });

  app.get("/customers.csv", { ...access, schema: { tags, summary: "Download the customer list" } }, async (request, reply) => {
    await audit(ctx.db, request.staff, "exported", "customers");
    const rows = await select().orderBy(desc(last)).limit(100_000);
    const body = "\uFEFF" + csvRow(["Name", "Email", "Phone", "Place", "Orders", "Spent", "First order", "Last order"]) + rows.map((c) => csvRow([c.name, c.email, c.phone, c.place ?? "", c.orders, c.spent, c.first.toISOString(), c.last.toISOString()])).join("");
    return reply.header("Content-Type", "text/csv; charset=utf-8").header("Content-Disposition", `attachment; filename="customers-${today()}.csv"`).send(body);
  });

  app.get("/customers/:id", { ...access, schema: { tags, summary: "One customer and their latest orders", params: z.object({ id: z.uuid() }) } }, async ({ params }) => {
    const [customer] = await select(eq(customers.id, params.id));
    if (!customer) throw notFound("Customer");
    const rows = await ctx.db.select().from(orders).where(eq(orders.customerId, params.id)).orderBy(desc(orders.placedAt)).limit(100);
    return { data: { customer: { ...customer, orders: await orderViews(ctx, ctx.db, rows), orderCount: customer.orders } } };
  });
};
