import { and, asc, desc, eq, exists, gte, ilike, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import type { Context } from "../../context.ts";
import { full, type Executor } from "../../db/client.ts";
import { collectionProducts, collections, products, sizes, variants, type productStatuses } from "../../db/schema.ts";
import { today } from "../../lib/dates.ts";
import { conflict, invalid, notFound } from "../../lib/errors.ts";
import { escapeLike, slugify } from "../../lib/schemas.ts";

/**
 * Price after the best active sale, worked out by the database so lists can sort
 * and filter by it. Checkout uses the same expression, so prices always agree.
 */
export const currentPrice = () => sql<number>`least(${full(products.price)}, coalesce((
  select min(case when d.type = 'percent' then greatest(1, round(${full(products.price)} * (100 - d.value) / 100.0)) else ${full(products.price)} - d.value end)
  from discounts d
  where d.kind = 'sale' and not d.paused and d.starts <= ${today()}::date and (d.ends is null or d.ends >= ${today()}::date)
    -- A sale worth more than the product skips it. Otherwise lowering a price could give it away.
    and (d.type = 'percent' or d.value < ${full(products.price)})
    and (d.scope = 'all'
      or (d.scope = 'products' and ${full(products.key)} = any(d.targets))
      or (d.scope = 'collections' and exists (
        select 1 from collection_products cp join collections c on c.id = cp.collection_id
        where cp.product_id = ${full(products.id)} and c.slug = any(d.targets))))
), ${full(products.price)}))::int`;

const columns = () => ({
  id: products.id, key: products.key, name: products.name, subtitle: products.subtitle, category: products.category, fit: products.fit,
  price: products.price, currentPrice: currentPrice(), color: products.color, colorHex: products.colorHex, description: products.description,
  gallery: products.gallery, status: products.status, isNew: products.isNew, isBestSeller: products.isBestSeller,
  lowStockLimit: products.lowStockLimit, createdAt: products.createdAt, updatedAt: products.updatedAt,
  variants: sql<{ id: string; size: string; stock: number | null }[]>`coalesce((
    select json_agg(json_build_object('id', v.id, 'size', v.size, 'stock', v.stock) order by v.position) from variants v where v.product_id = ${full(products.id)}), '[]')`,
  collections: sql<{ slug: string; name: string; visible: boolean }[]>`coalesce((
    select json_agg(json_build_object('slug', c.slug, 'name', c.name, 'visible', c.visible) order by c.position)
    from collection_products cp join collections c on c.id = cp.collection_id where cp.product_id = ${full(products.id)}), '[]')`,
});

export type ProductRow = Awaited<ReturnType<typeof findProducts>>[number];
export const findProducts = (db: Executor, where?: SQL) => db.select(columns()).from(products).where(where).orderBy(asc(products.position), desc(products.createdAt));

/** What shoppers see: no stock counts, drafts or hidden collections. */
export const publicProduct = (ctx: Context, p: ProductRow) => ({
  key: p.key, name: p.name, subtitle: p.subtitle, category: p.category, fit: p.fit,
  price: p.price, salePrice: p.currentPrice < p.price ? p.currentPrice : null,
  color: p.color, colorHex: p.colorHex, description: p.description,
  sizes: p.variants.map((v) => v.size), soldOutSizes: p.variants.filter((v) => v.stock === 0).map((v) => v.size),
  collections: p.collections.filter((c) => c.visible).map((c) => c.name),
  gallery: p.gallery.map((image) => ctx.storage.url(image)), isNew: p.isNew, isBestSeller: p.isBestSeller,
});

export const adminProduct = (ctx: Context, p: ProductRow) => ({
  ...publicProduct(ctx, p),
  collections: p.collections.map((c) => c.name),
  status: p.status,
  stock: p.variants.every((v) => v.stock === null) ? null : Object.fromEntries(p.variants.map((v) => [v.size, v.stock])),
  lowStockLimit: p.lowStockLimit, createdAt: p.createdAt, updatedAt: p.updatedAt,
});

export type ProductQuery = {
  keys?: string[] | undefined; q?: string | undefined; category?: string | undefined; collection?: string | undefined;
  color: string[]; size: string[]; fit: string[]; price: string[];
  new?: unknown; best?: unknown; sort?: "featured" | "newest" | "price-asc" | "price-desc" | undefined;
  minPrice?: number | undefined; maxPrice?: number | undefined; status?: (typeof productStatuses)[number] | undefined;
  page: number; limit: number;
};

/** The price filters on the shop page. */
const priceBands: Record<string, [number, number]> = { "under-40": [0, 39_999], "40-60": [40_000, 60_000], "over-60": [60_001, 2_000_000_000] };

/** Every word must appear. A plural also matches its singular, so "shirts" finds "shirt". */
export const matchesWords = (query: string) =>
  and(...query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8).map((word) =>
    or(ilike(products.searchText, `%${escapeLike(word)}%`), word.length > 3 ? ilike(products.searchText, `%${escapeLike(word.replace(/s$/, ""))}%`) : undefined)));

export async function listProducts(db: Executor, q: ProductQuery) {
  const price = currentPrice();
  const bands = q.price.flatMap((band) => priceBands[band] ? [priceBands[band]] : []);
  const where = and(
    q.status && eq(products.status, q.status),
    q.keys ? inArray(products.key, q.keys) : undefined,
    q.q ? matchesWords(q.q) : undefined,
    q.category ? eq(products.category, q.category) : undefined,
    q.color.length ? inArray(products.color, q.color) : undefined,
    q.fit.length ? inArray(products.fit, q.fit) : undefined,
    q.new ? eq(products.isNew, true) : undefined,
    q.best ? eq(products.isBestSeller, true) : undefined,
    q.size.length ? exists(db.select({ one: sql`1` }).from(variants).where(and(eq(variants.productId, products.id), inArray(variants.size, q.size)))) : undefined,
    q.collection ? exists(db.select({ one: sql`1` }).from(collectionProducts).innerJoin(collections, eq(collections.id, collectionProducts.collectionId))
      .where(and(eq(collectionProducts.productId, products.id), eq(collections.slug, q.collection), q.status === "Live" ? eq(collections.visible, true) : undefined))) : undefined,
    bands.length ? or(...bands.map(([min, max]) => and(gte(price, min), lte(price, max)))) : undefined,
    q.minPrice !== undefined ? gte(price, q.minPrice) : undefined,
    q.maxPrice !== undefined ? lte(price, q.maxPrice) : undefined,
  );
  const order = {
    featured: [asc(products.position), desc(products.createdAt)],
    newest: [desc(products.isNew), desc(products.createdAt)],
    "price-asc": [asc(price)], "price-desc": [desc(price)],
  }[q.sort ?? "featured"];
  const [rows, total] = await Promise.all([
    // The id at the end keeps pages stable when several products tie.
    db.select(columns()).from(products).where(where).orderBy(...order, asc(products.id)).limit(q.limit).offset((q.page - 1) * q.limit),
    db.$count(products, where),
  ]);
  return { rows, total };
}

/** Colours, sizes, fits and categories in use, with how many live products have each. */
export async function facets(db: Executor) {
  const count = sql<number>`count(*)::int`;
  const live = eq(products.status, "Live");
  const [colors, byCategory, byFit, bySize] = await Promise.all([
    db.select({ name: products.color, hex: sql<string>`min(${products.colorHex})`, count }).from(products).where(live).groupBy(products.color).orderBy(sql`min(${products.position})`),
    db.select({ name: products.category, count }).from(products).where(live).groupBy(products.category).orderBy(sql`min(${products.position})`),
    db.select({ name: products.fit, count }).from(products).where(live).groupBy(products.fit).orderBy(sql`min(${products.position})`),
    db.select({ name: variants.size, count }).from(variants).innerJoin(products, eq(products.id, variants.productId)).where(live).groupBy(variants.size).orderBy(sql`min(${variants.position})`),
  ]);
  return { colors, categories: byCategory, fits: byFit, sizes: bySize };
}

/** Same collection first, then same category, then everything else. */
export async function relatedProducts(db: Executor, product: ProductRow, limit = 5) {
  const slugs = product.collections.map((c) => c.slug);
  const shared = slugs.length ? sql`(exists (select 1 from collection_products cp join collections c on c.id = cp.collection_id where cp.product_id = ${products.id} and ${inArray(sql`c.slug`, slugs)}))::int * 2` : sql`0`;
  return db.select(columns()).from(products).where(and(eq(products.status, "Live"), sql`${products.id} <> ${product.id}`))
    .orderBy(desc(sql`${shared} + (${products.category} = ${product.category})::int`), asc(products.position)).limit(limit);
}

// ---- Changes made by staff ---------------------------------------------------------

export type ProductInput = {
  name: string; subtitle: string; category: string; fit: string; price: number; color: string; colorHex: string; description: string;
  gallery: string[]; status: (typeof productStatuses)[number]; isNew: boolean; isBestSeller: boolean; lowStockLimit: number | null;
  sizes: string[]; collections: string[];
  stock: Record<string, number | null> | null;
  /** The stock shown when editing began. If a sale has changed it since, the save is refused. */
  expectedStock?: Record<string, number | null> | null | undefined;
};

const searchText = (p: Pick<ProductInput, "name" | "subtitle" | "category" | "color" | "fit" | "description" | "collections">) =>
  [p.name, p.subtitle, p.category, p.color, p.fit, p.description, ...p.collections].join(" ").toLowerCase();

/** Rebuilds the search words of the given products, after a collection is renamed or changes. */
export async function refreshSearch(db: Executor, ids: string[]) {
  if (!ids.length) return;
  for (const p of await findProducts(db, inArray(products.id, ids))) {
    await db.update(products).set({ searchText: searchText({ ...p, collections: p.collections.map((c) => c.name) }) }).where(eq(products.id, p.id));
  }
}

/** Catalogue edits take turns. They are rare, touch the same rows in different orders, and would block each other. */
export const lockCatalog = (tx: Executor) => tx.execute(sql`select pg_advisory_xact_lock(4815162344)`);

export async function saveProduct(ctx: Context, tx: Executor, key: string | null, input: ProductInput) {
  await lockCatalog(tx);
  const gallery = await ctx.storage.toPaths(tx, input.gallery);
  const { sizes: offered, collections: names, stock, expectedStock, ...fields } = input;
  const values = { ...fields, gallery, searchText: searchText(input), updatedAt: new Date() };

  let id: string;
  if (key) {
    const [row] = await tx.update(products).set(values).where(eq(products.key, key)).returning({ id: products.id });
    if (!row) throw notFound("Product");
    id = row.id;
  } else {
    const base = slugify(input.name.replace(/^the /i, ""));
    const taken = new Set((await tx.select({ key: products.key }).from(products).where(sql`${products.key} ~ ${`^${base}(-[0-9]+)?$`}`)).map((row) => row.key));
    // "new" and "facets" are pages of their own, so a product cannot use those addresses.
    let candidate = ["new", "facets"].includes(base) ? `${base}-2` : base;
    for (let n = 2; taken.has(candidate); n++) candidate = `${base}-${n}`;
    const [row] = await tx.insert(products).values({ ...values, key: candidate }).returning({ id: products.id });
    id = row!.id;
  }

  const found = names.length ? await tx.select({ id: collections.id, name: collections.name }).from(collections).where(inArray(collections.name, names)) : [];
  if (found.length !== new Set(names).size) throw invalid("One of the chosen collections no longer exists. Reload the page and try again.", { collections: "Choose from the current collections." });
  await tx.delete(collectionProducts).where(eq(collectionProducts.productId, id));
  if (found.length) await tx.insert(collectionProducts).values(found.map((c) => ({ collectionId: c.id, productId: id })));

  // Locked so an order placed at this moment either finishes first or waits.
  const current = await tx.select().from(variants).where(eq(variants.productId, id)).orderBy(asc(variants.id)).for("update");
  if (expectedStock !== undefined) {
    const moved = current.filter((v) => offered.includes(v.size) && (expectedStock?.[v.size] ?? null) !== v.stock);
    if (moved.length) throw conflict(`Stock changed while you were editing: ${moved.map((v) => `${v.size} now has ${v.stock ?? "no count"}`).join(", ")}. Reload the page and try again.`);
  }
  const removed = current.filter((v) => !offered.includes(v.size)).map((v) => v.id);
  if (removed.length) await tx.delete(variants).where(inArray(variants.id, removed));
  await tx.insert(variants)
    .values(offered.map((size) => ({ productId: id, size, position: (sizes as readonly string[]).indexOf(size), stock: stock ? stock[size] ?? 0 : null })))
    .onConflictDoUpdate({ target: [variants.productId, variants.size], set: { stock: sql`excluded.stock`, position: sql`excluded.position` } });

  const [product] = await findProducts(tx, eq(products.id, id));
  return product!;
}

export type CollectionInput = { name: string; tagline: string; image: string; visible: boolean; products: string[] };

export async function saveCollection(ctx: Context, tx: Executor, slug: string | null, input: CollectionInput) {
  await lockCatalog(tx);
  const [image] = await ctx.storage.toPaths(tx, [input.image]);
  const values = { name: input.name, tagline: input.tagline, visible: input.visible, image: image! };
  const members = input.products.length ? await tx.select({ id: products.id }).from(products).where(inArray(products.key, input.products)) : [];
  if (members.length !== new Set(input.products).size) throw invalid("One of the chosen products no longer exists. Reload the page and try again.", { products: "Choose from the current products." });

  let id: string;
  if (slug) {
    const [row] = await tx.update(collections).set(values).where(eq(collections.slug, slug)).returning({ id: collections.id });
    if (!row) throw notFound("Collection");
    id = row.id;
  } else {
    const base = slugify(input.name);
    const taken = new Set((await tx.select({ slug: collections.slug }).from(collections)).map((row) => row.slug));
    let candidate = base;
    for (let n = 2; taken.has(candidate); n++) candidate = `${base}-${n}`;
    const [row] = await tx.insert(collections).values({ ...values, slug: candidate, position: taken.size }).returning({ id: collections.id });
    id = row!.id;
  }
  const before = await tx.delete(collectionProducts).where(eq(collectionProducts.collectionId, id)).returning({ id: collectionProducts.productId });
  if (members.length) await tx.insert(collectionProducts).values(members.map((p) => ({ collectionId: id, productId: p.id })));
  await refreshSearch(tx, [...new Set([...before, ...members].map((p) => p.id))]);
  return (await listCollections(ctx, tx, { id }))[0]!;
}

export async function listCollections(ctx: Context, db: Executor, filter: { visible?: boolean; slug?: string; id?: string } = {}) {
  const rows = await db.select({
    slug: collections.slug, name: collections.name, tagline: collections.tagline, image: collections.image, visible: collections.visible,
    products: sql<string[]>`coalesce((select json_agg(p.key order by p.position) from collection_products cp join products p on p.id = cp.product_id
      where cp.collection_id = ${full(collections.id)} ${filter.visible ? sql`and p.status = 'Live'` : sql``}), '[]')`,
  }).from(collections).where(and(
    filter.visible ? eq(collections.visible, true) : undefined, filter.slug ? eq(collections.slug, filter.slug) : undefined, filter.id ? eq(collections.id, filter.id) : undefined,
  )).orderBy(asc(collections.position), asc(collections.name));
  return rows.map((row) => ({ ...row, image: ctx.storage.url(row.image) }));
}
