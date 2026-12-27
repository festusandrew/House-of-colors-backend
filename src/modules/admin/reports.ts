import { and, desc, eq, sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Context } from "../../context.ts";
import { customers, orders, products } from "../../db/schema.ts";
import { TIME_ZONE, today } from "../../lib/dates.ts";
import { can } from "../../lib/permissions.ts";
import { matchesWords } from "../catalog/service.ts";
import { getSettings } from "../settings/service.ts";
import { customerSearch } from "./customers.ts";
import { orderSearch } from "./orders.ts";

const tags = ["Admin: overview"];

export const reportRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  app.get("/overview", { config: { permission: "reports" }, schema: { tags, summary: "Sales, best sellers, low stock and orders to pack", querystring: z.object({ days: z.coerce.number().int().min(1).max(366).default(30) }) } }, async ({ query: { days } }) => {
    const settings = await getSettings(ctx.db);
    // Sales are product revenue that has been paid for: no delivery fees, and no cancelled or refunded orders.
    const lines = sql`
      select o.id as order_id, (o.placed_at at time zone ${TIME_ZONE})::date as day, l.key, l.color, l.color_hex, l.quantity, l.price * l.quantity - l.discount as sales
      from orders o join order_lines l on l.order_id = o.id
      where o.payment_status = 'paid' and o.status <> 'Cancelled' and o.placed_at >= ((${today()}::date - ${days * 2 - 1}::int)::timestamp at time zone ${TIME_ZONE})`;
    const start = sql`(${today()}::date - ${days - 1}::int)`;
    const [periods, daily, colors, best, low, toPack, awaitingPayment] = await Promise.all([
      ctx.db.execute<{ current: boolean; sales: number; orders: number; units: number }>(sql`with lines as (${lines}) select day >= ${start} as current, sum(sales)::float8 as sales, count(distinct order_id)::int as orders, sum(quantity)::int as units from lines group by 1`),
      ctx.db.execute<{ date: string; sales: number; orders: number }>(sql`with lines as (${lines}) select to_char(d, 'YYYY-MM-DD') as date, coalesce(sum(sales), 0)::float8 as sales, count(distinct order_id)::int as orders
        from generate_series(${start}, ${today()}::date, interval '1 day') d left join lines on lines.day = d::date group by d order by d`),
      ctx.db.execute<{ name: string; hex: string; sales: number; units: number }>(sql`with lines as (${lines}) select color as name, min(color_hex) as hex, sum(sales)::float8 as sales, sum(quantity)::int as units from lines where day >= ${start} group by color order by sales desc`),
      ctx.db.execute<{ key: string; name: string; image: string; sales: number; units: number }>(sql`with lines as (${lines}) select l.key, p.name, p.gallery[1] as image, sum(l.sales)::float8 as sales, sum(l.quantity)::int as units
        from lines l join products p on p.key = l.key where l.day >= ${start} group by l.key, p.name, p.gallery order by sales desc limit 5`),
      ctx.db.execute<{ key: string; name: string; size: string; stock: number }>(sql`select p.key, p.name, v.size, v.stock from variants v join products p on p.id = v.product_id
        where p.status = 'Live' and v.stock < coalesce(p.low_stock_limit, ${settings.lowStockLimit}::int) order by v.stock, p.name, v.position limit 50`),
      ctx.db.$count(orders, and(eq(orders.status, "Received"), eq(orders.paymentStatus, "paid"))),
      ctx.db.$count(orders, and(eq(orders.status, "Received"), eq(orders.paymentStatus, "pending"))),
    ]);
    const period = (current: boolean) => {
      const row = periods.rows.find((p) => p.current === current) ?? { sales: 0, orders: 0, units: 0 };
      return { sales: row.sales, orders: row.orders, units: row.units, average: row.orders ? Math.round(row.sales / row.orders) : 0 };
    };
    return { data: {
      days, current: period(true), previous: period(false), daily: daily.rows, colors: colors.rows,
      bestSellers: best.rows.map((p) => ({ ...p, image: ctx.storage.url(p.image) })), lowStock: low.rows, toPack, awaitingPayment,
    } };
  });

  app.get("/search", { config: { permission: "any" }, schema: { tags, summary: "Find orders, customers and products", querystring: z.object({ q: z.string().trim().min(2, "Type at least 2 letters.").max(100) }) } }, async ({ query: { q }, staff }) => {
    const [foundOrders, foundCustomers, foundProducts] = await Promise.all([
      can(staff.role, "orders") ? ctx.db.select({ id: orders.number, name: sql<string>`${orders.firstName} || ' ' || ${orders.lastName}`, total: orders.total, status: orders.status }).from(orders).where(orderSearch(q)).orderBy(desc(orders.placedAt)).limit(5) : [],
      can(staff.role, "customers") ? ctx.db.select({ id: customers.id, name: sql<string>`${customers.firstName} || ' ' || ${customers.lastName}`, email: customers.email }).from(customers).where(customerSearch(q)).limit(5) : [],
      can(staff.role, "catalog") ? ctx.db.select({ key: products.key, name: products.name, status: products.status }).from(products).where(matchesWords(q)).limit(5) : [],
    ]);
    return { data: { orders: foundOrders, customers: foundCustomers, products: foundProducts } };
  });
};
