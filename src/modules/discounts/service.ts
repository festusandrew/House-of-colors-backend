import { and, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import type { Executor } from "../../db/client.ts";
import { banners, collections, customers, discounts, orders, products } from "../../db/schema.ts";
import { today } from "../../lib/dates.ts";
import { conflict, invalid, notFound } from "../../lib/errors.ts";

export type Discount = typeof discounts.$inferSelect;
export type DiscountInput = Pick<Discount, "kind" | "name" | "type" | "value" | "scope" | "targets" | "minimum" | "usageLimit" | "oncePerCustomer" | "starts" | "ends" | "paused">;

export function discountStatus(d: Pick<Discount, "starts" | "ends" | "paused">, on = today()) {
  if (d.ends && d.ends < on) return "Ended";
  if (d.paused) return "Paused";
  return d.starts > on ? "Scheduled" : "Active";
}

export const discountView = (d: Discount) => ({
  id: d.id, kind: d.kind, name: d.name, type: d.type, value: d.value, scope: d.scope, targets: d.targets, minimum: d.minimum,
  limit: d.usageLimit, uses: d.uses, oncePerCustomer: d.oncePerCustomer, starts: d.starts, ends: d.ends ?? "", paused: d.paused, status: discountStatus(d),
});

export const listDiscounts = (db: Executor) => db.select().from(discounts).orderBy(desc(discounts.createdAt));

/** Finds a code and says plainly why it cannot be used. `lock` holds it while an order is placed. */
export async function findCode(db: Executor, name: string, emails: string[], lock = false) {
  const query = db.select().from(discounts).where(and(eq(discounts.kind, "code"), eq(sql`upper(${discounts.name})`, name.trim().toUpperCase())));
  const [code] = lock ? await query.for("update") : await query;
  const refuse = (message: string) => invalid(message, { code: message });
  // Scheduled and paused codes get the same answer as made-up ones, so upcoming codes cannot be discovered.
  const status = code && discountStatus(code);
  if (!code || status === "Scheduled" || status === "Paused") throw refuse("That code isn’t valid.");
  if (status === "Ended") throw refuse("That code has ended.");
  if (code.usageLimit > 0 && code.uses >= code.usageLimit) throw refuse("That code has been used up.");
  if (code.oncePerCustomer && emails.length) {
    const [used] = await db.select({ id: orders.id }).from(orders).innerJoin(customers, eq(customers.id, orders.customerId))
      .where(and(eq(orders.discountId, code.id), ne(orders.status, "Cancelled"), or(inArray(orders.email, emails), inArray(customers.email, emails)))).limit(1);
    if (used) throw refuse("You’ve already used that code.");
  }
  return code;
}

/** Checks the parts of a discount that depend on what is in the store. */
export async function saveDiscount(tx: Executor, id: string | null, input: DiscountInput) {
  if (input.scope !== "all") {
    const [table, column] = input.scope === "products" ? ([products, products.key] as const) : ([collections, collections.slug] as const);
    const found = await tx.select({ name: column }).from(table).where(inArray(column, input.targets));
    if (found.length !== new Set(input.targets).size) throw invalid("Something you chose no longer exists. Reload the page and try again.", { targets: "Choose from the current list." });
  }
  if (input.kind === "sale" && input.type === "amount") {
    const scope = input.scope === "products" ? inArray(products.key, input.targets)
      : input.scope === "collections" ? sql`exists (select 1 from collection_products cp join collections c on c.id = cp.collection_id where cp.product_id = ${products.id} and ${inArray(sql`c.slug`, input.targets)})`
        : undefined;
    const [cheapest] = await tx.select({ name: products.name, price: products.price }).from(products).where(and(ne(products.status, "Archived"), scope)).orderBy(products.price).limit(1);
    if (cheapest && input.value >= cheapest.price) {
      const message = `Enter less than ₦${cheapest.price.toLocaleString("en-NG")}, the price of ${cheapest.name}.`;
      throw invalid(message, { value: message });
    }
  }
  if (!id) return (await tx.insert(discounts).values(input).returning())[0]!;
  const { kind, ...changes } = input;
  const [row] = await tx.update(discounts).set(changes).where(and(eq(discounts.id, id), eq(discounts.kind, kind))).returning();
  if (!row) throw notFound("Discount");
  return row;
}

export async function deleteDiscount(tx: Executor, id: string) {
  const [row] = await tx.select().from(discounts).where(eq(discounts.id, id)).for("update");
  if (!row) throw notFound("Discount");
  // Deleting a used code would erase who has used it, so a "once per customer" code could be made again and reused.
  if (row.uses > 0) throw conflict(`${row.name} has been used in ${row.uses} ${row.uses === 1 ? "order" : "orders"}, so it can’t be deleted. Pause it or give it an end date instead.`);
  const [shown] = await tx.select({ title: banners.title }).from(banners).where(eq(banners.discountId, id)).limit(1);
  if (shown) throw conflict(`The banner “${shown.title}” shows this discount. Change or delete the banner first.`);
  await tx.delete(discounts).where(eq(discounts.id, id));
  return row;
}
