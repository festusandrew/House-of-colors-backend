import { eq, inArray, sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { z } from "zod";
import type { Context } from "../../context.ts";
import { categories, collections, discounts, fits, media, orderLines, products, productStatuses, sizes, variants } from "../../db/schema.ts";
import { conflict, invalid, notFound } from "../../lib/errors.ts";
import { colorHex, day, keyList, naira, pageInfo, paging, slug, text } from "../../lib/schemas.ts";
import { adminProduct, findProducts, listCollections, listProducts, lockCatalog, refreshSearch, saveCollection, saveProduct } from "../catalog/service.ts";
import { deleteDiscount, discountView, listDiscounts, saveDiscount } from "../discounts/service.ts";
import { getSettings } from "../settings/service.ts";
import { audit } from "./audit.ts";

const access = { config: { permission: "catalog" as const } };
const offers = { config: { permission: "discounts" as const } };
const count = z.number().int("Use whole numbers.").min(0, "Enter zero or more.").max(1_000_000);
const photo = z.string().min(1, "Add a photo.").max(500);
const stock = z.partialRecord(z.enum(sizes), count.nullable()).nullable();

const productBody = z.object({
  name: text("Enter a name.", 120), subtitle: text("Enter a short line under the name.", 200), category: z.enum(categories), fit: z.enum(fits),
  price: naira.min(1, "Enter a price above zero."), color: text("Enter a colour name.", 60), colorHex, description: text("Enter a description.", 3000),
  gallery: z.array(photo).min(1, "Add at least one photo.").max(12), status: z.enum(productStatuses), isNew: z.boolean().default(false), isBestSeller: z.boolean().default(false),
  lowStockLimit: count.nullable().default(null), sizes: z.array(z.enum(sizes)).min(1, "Choose at least one size.").transform((v) => [...new Set(v)]),
  collections: z.array(z.string().max(120)).max(50).default([]),
  stock: stock.describe("Units per size. Null means stock is not tracked."),
  expectedStock: stock.optional().describe("The stock shown when editing began. The save is refused if an order has changed it since."),
});
const collectionBody = z.object({ name: text("Enter a name.", 80), tagline: text("Enter a tagline.", 200), image: photo, visible: z.boolean(), products: z.array(slug).max(1000).default([]) });
const discountBody = z.object({
  kind: z.enum(["code", "sale"]), name: text("Enter a name.", 60), type: z.enum(["percent", "amount", "delivery"]), value: naira.default(0),
  scope: z.enum(["all", "collections", "products"]), targets: z.array(slug).max(500).default([]), minimum: naira.default(0), limit: count.default(0),
  oncePerCustomer: z.boolean().default(false), starts: day, ends: day.or(z.literal("")).default(""), paused: z.boolean().default(false),
}).superRefine((d, ctx) => {
  const fail = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
  if (d.kind === "code" && !/^[A-Za-z0-9_-]{3,30}$/.test(d.name)) fail("name", "Use 3 to 30 letters, numbers or dashes, with no spaces.");
  if (d.kind === "sale" && d.type === "delivery") fail("type", "Free delivery only works as a code.");
  if (d.type === "percent" && (d.value < 1 || d.value > 100)) fail("value", "Enter a percentage from 1 to 100.");
  if (d.kind === "sale" && d.type === "percent" && d.value > 95) fail("value", "A sale can take off up to 95%.");
  if (d.type === "amount" && d.value < 1) fail("value", "Enter an amount above zero.");
  if (d.scope !== "all" && !d.targets.length) fail("targets", "Choose at least one.");
  if (d.ends && d.ends < d.starts) fail("ends", "The end date must be on or after the start date.");
}).transform(({ limit, ends, ...d }) => ({
  ...d, name: d.kind === "code" ? d.name.toUpperCase() : d.name, usageLimit: d.kind === "code" ? limit : 0, ends: ends || null,
  // Settings that do not apply are cleared, so they cannot take effect later by surprise.
  value: d.type === "delivery" ? 0 : d.value, scope: d.type === "delivery" ? "all" as const : d.scope, targets: d.scope === "all" || d.type === "delivery" ? [] : [...new Set(d.targets)],
  minimum: d.kind === "code" ? d.minimum : 0, oncePerCustomer: d.kind === "code" && d.oncePerCustomer,
}));

// A large photo needs over 100 MB while it is resized. One at a time keeps a small server from running out.
sharp.cache(false);
let last: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const mine = last.then(work);
  last = mine.catch(() => {});
  return mine;
}

export const adminCatalogRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  // ---- Products
  const tags = ["Admin: products"];
  const byKey = z.object({ key: slug });
  app.get("/products", { ...access, schema: { tags, summary: "All products, including drafts", querystring: z.object({ ...paging, keys: keyList, q: z.string().trim().max(100).optional(), status: z.enum(productStatuses).optional(), sort: z.enum(["featured", "newest", "price-asc", "price-desc"]).optional() }) } }, async ({ query }) => {
    const [{ rows, total }, { lowStockLimit }] = await Promise.all([listProducts(ctx.db, { ...query, color: [], size: [], fit: [], price: [] }), getSettings(ctx.db)]);
    return { data: rows.map((p) => adminProduct(ctx, p)), page: pageInfo(query.page, query.limit, total), lowStockLimit };
  });
  app.get("/products/:key", { ...access, schema: { tags, summary: "One product", params: byKey } }, async ({ params }) => {
    const [product] = await findProducts(ctx.db, eq(products.key, params.key));
    if (!product) throw notFound("Product");
    // The store's own limit comes along, because people who edit products may not open the settings.
    return { data: { product: adminProduct(ctx, product) }, lowStockLimit: (await getSettings(ctx.db)).lowStockLimit };
  });
  app.post("/products", { ...access, schema: { tags, summary: "Add a product", body: productBody } }, async (request, reply) => {
    const product = await ctx.db.transaction(async (tx) => {
      const saved = await saveProduct(ctx, tx, null, request.body);
      await audit(tx, request.staff, "added product", saved.key);
      return saved;
    });
    return reply.code(201).send({ data: { product: adminProduct(ctx, product) } });
  });
  app.put("/products/:key", { ...access, schema: { tags, summary: "Save a product", params: byKey, body: productBody } }, async (request) => {
    const product = await ctx.db.transaction(async (tx) => {
      const [before] = await findProducts(tx, eq(products.key, request.params.key));
      const saved = await saveProduct(ctx, tx, request.params.key, request.body);
      await audit(tx, request.staff, "changed product", saved.key, { price: [before!.price, saved.price], status: [before!.status, saved.status], stock: request.body.stock });
      return saved;
    });
    return { data: { product: adminProduct(ctx, product) } };
  });
  app.post("/products/status", { ...access, schema: { tags, summary: "Show, hide or archive several products", body: z.object({ keys: z.array(slug).min(1).max(200), status: z.enum(productStatuses) }) } }, async (request) => {
    const { keys, status } = request.body;
    const rows = await ctx.db.transaction(async (tx) => {
      await lockCatalog(tx);
      const changed = await tx.update(products).set({ status, updatedAt: new Date() }).where(inArray(products.key, keys)).returning({ key: products.key });
      await audit(tx, request.staff, `set products to ${status}`, changed.map((p) => p.key).join(", "));
      return changed;
    });
    return { data: { changed: rows.length } };
  });
  app.delete("/products/:key", { ...access, schema: { tags, summary: "Delete a product nobody has bought", params: byKey } }, async (request) => {
    await ctx.db.transaction(async (tx) => {
      await lockCatalog(tx);
      const [product] = await tx.select().from(products).where(eq(products.key, request.params.key));
      if (!product) throw notFound("Product");
      // Waits for any order being placed for it, so the check below sees that order.
      await tx.select({ id: variants.id }).from(variants).where(eq(variants.productId, product.id)).orderBy(variants.id).for("update");
      const [sold] = await tx.select({ id: orderLines.id }).from(orderLines).where(eq(orderLines.key, product.key)).limit(1);
      if (sold) throw conflict(`${product.name} has been ordered, so it can’t be deleted. Archive it instead.`);
      await tx.delete(products).where(eq(products.id, product.id));
      await audit(tx, request.staff, "deleted product", product.key);
    });
    return { data: null };
  });

  // ---- Collections
  const bySlug = z.object({ slug });
  app.get("/collections", { ...access, schema: { tags, summary: "All collections, including hidden ones" } }, async () => ({ data: await listCollections(ctx, ctx.db) }));
  app.post("/collections", { ...access, schema: { tags, summary: "Add a collection", body: collectionBody } }, async (request, reply) => {
    const saved = await ctx.db.transaction(async (tx) => {
      const collection = await saveCollection(ctx, tx, null, request.body);
      await audit(tx, request.staff, "added collection", collection.slug);
      return collection;
    });
    return reply.code(201).send({ data: saved });
  });
  app.put("/collections/:slug", { ...access, schema: { tags, summary: "Save a collection", params: bySlug, body: collectionBody } }, async (request) => ({
    data: await ctx.db.transaction(async (tx) => {
      const collection = await saveCollection(ctx, tx, request.params.slug, request.body);
      await audit(tx, request.staff, "changed collection", collection.slug);
      return collection;
    }),
  }));
  app.delete("/collections/:slug", { ...access, schema: { tags, summary: "Delete a collection. Its products stay.", params: bySlug } }, async (request) => {
    const target = request.params.slug;
    await ctx.db.transaction(async (tx) => {
      await lockCatalog(tx);
      const [used] = await tx.select({ name: discounts.name }).from(discounts).where(sql`${discounts.scope} = 'collections' and ${target} = any(${discounts.targets})`).limit(1);
      if (used) throw conflict(`The discount ${used.name} uses this collection. Change that first, or hide the collection.`);
      const [collection] = await tx.select({ id: collections.id }).from(collections).where(eq(collections.slug, target));
      if (!collection) throw notFound("Collection");
      const members = await tx.execute<{ product_id: string }>(sql`select product_id from collection_products where collection_id = ${collection.id}`);
      await tx.delete(collections).where(eq(collections.id, collection.id));
      await refreshSearch(tx, members.rows.map((m) => m.product_id));
      await audit(tx, request.staff, "deleted collection", target);
    });
    return { data: null };
  });

  // ---- Photos
  app.post("/media", { config: { permission: "catalog", rateLimit: { max: 60, timeWindow: "1 minute" } }, schema: { tags, summary: "Upload a photo as multipart/form-data. Returns its address.", consumes: ["multipart/form-data"] } }, async (request, reply) => {
    const file = await request.file();
    if (!file) throw invalid("Choose a photo to upload.");
    const input = await file.toBuffer();
    const image = await inTurn(async () => {
      // Drawn again from its pixels, which removes hidden details such as where it was taken, and anything that is not a picture.
      const source = sharp(input, { limitInputPixels: 60_000_000 });
      const { format } = await source.metadata();
      if (!["jpeg", "png", "webp"].includes(format)) throw new Error("Wrong format");
      return source.rotate().resize(1800, 1800, { fit: "inside", withoutEnlargement: true }).webp({ quality: 84 }).toBuffer({ resolveWithObject: true });
    }).catch(() => { throw invalid("That file isn’t a photo we can use. Choose a JPG, PNG or WebP."); });
    const path = `media/${randomUUID()}.webp`;
    const { width, height, size } = image.info;
    await ctx.storage.put(path, image.data);
    await ctx.db.insert(media).values({ path, width, height, size, staffId: request.staff.id });
    return reply.code(201).send({ data: { url: ctx.storage.url(path), width, height } });
  });

  // ---- Discounts
  const discountTags = ["Admin: discounts"];
  const byId = z.object({ id: z.uuid() });
  app.get("/discounts", { ...offers, schema: { tags: discountTags, summary: "All codes and sales" } }, async () => ({ data: (await listDiscounts(ctx.db)).map(discountView) }));
  app.post("/discounts", { ...offers, schema: { tags: discountTags, summary: "Add a code or a sale", body: discountBody } }, async (request, reply) => {
    const saved = await ctx.db.transaction(async (tx) => {
      const discount = await saveDiscount(tx, null, request.body);
      await audit(tx, request.staff, "added discount", discount.name, request.body);
      return discount;
    });
    return reply.code(201).send({ data: discountView(saved) });
  });
  app.put("/discounts/:id", { ...offers, schema: { tags: discountTags, summary: "Save a discount", params: byId, body: discountBody } }, async (request) => ({
    data: discountView(await ctx.db.transaction(async (tx) => {
      const discount = await saveDiscount(tx, request.params.id, request.body);
      await audit(tx, request.staff, "changed discount", discount.name, request.body);
      return discount;
    })),
  }));
  app.patch("/discounts/:id", { ...offers, schema: { tags: discountTags, summary: "Pause or resume", params: byId, body: z.object({ paused: z.boolean() }) } }, async (request) => ({
    data: discountView(await ctx.db.transaction(async (tx) => {
      const [discount] = await tx.update(discounts).set(request.body).where(eq(discounts.id, request.params.id)).returning();
      if (!discount) throw notFound("Discount");
      await audit(tx, request.staff, request.body.paused ? "paused discount" : "resumed discount", discount.name);
      return discount;
    })),
  }));
  app.delete("/discounts/:id", { ...offers, schema: { tags: discountTags, summary: "Delete a discount nobody has used", params: byId } }, async (request) => {
    await ctx.db.transaction(async (tx) => {
      const discount = await deleteDiscount(tx, request.params.id);
      await audit(tx, request.staff, "deleted discount", discount.name);
    });
    return { data: null };
  });
};
