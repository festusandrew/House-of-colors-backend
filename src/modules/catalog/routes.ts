import { eq } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Context } from "../../context.ts";
import { products } from "../../db/schema.ts";
import { notFound } from "../../lib/errors.ts";
import { keyList, list, naira, nigerianStates, pageInfo, paging, slug } from "../../lib/schemas.ts";
import { activeBanners } from "../banners/service.ts";
import { getSettings } from "../settings/service.ts";
import { listStories } from "../content/service.ts";
import { facets, findProducts, listCollections, listProducts, publicProduct, relatedProducts } from "./service.ts";

/** Pages anyone can see. Browsers and CDNs keep them for a short while, which takes most of the load. */
export const catalogRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  app.addHook("onSend", async (_request, reply) => {
    if (reply.statusCode === 200) reply.header("Cache-Control", "public, max-age=30, stale-while-revalidate=300");
  });
  // No request limit here: the website's own server makes these calls for every visitor.
  const open = { config: { rateLimit: false as const } };

  app.get("/products", { ...open, schema: { tags: ["Shop"], summary: "Products, with the shop page's filters", querystring: z.object({
    ...paging, keys: keyList, q: z.string().trim().max(100).optional(), category: z.string().max(80).optional(), collection: slug.optional(),
    color: list(z.string().max(80)), size: list(z.string().max(10)), fit: list(z.string().max(80)), price: list(z.enum(["under-40", "40-60", "over-60"])),
    new: z.string().optional(), best: z.string().optional(), minPrice: z.coerce.number().pipe(naira).optional(), maxPrice: z.coerce.number().pipe(naira).optional(),
    sort: z.enum(["featured", "newest", "price-asc", "price-desc"]).optional(),
  }) } }, async ({ query }) => {
    const { rows, total } = await listProducts(ctx.db, { ...query, status: "Live" });
    return { data: rows.map((p) => publicProduct(ctx, p)), page: pageInfo(query.page, query.limit, total) };
  });

  app.get("/products/facets", { ...open, schema: { tags: ["Shop"], summary: "Colours, sizes, fits and categories to filter by" } }, async () => ({ data: await facets(ctx.db) }));

  app.get("/products/:key", { ...open, schema: { tags: ["Shop"], summary: "One product and similar ones", params: z.object({ key: slug }) } }, async ({ params }) => {
    const [product] = await findProducts(ctx.db, eq(products.key, params.key));
    if (product?.status !== "Live") throw notFound("Product");
    const related = await relatedProducts(ctx.db, product);
    return { data: { product: publicProduct(ctx, product), related: related.map((p) => publicProduct(ctx, p)) } };
  });

  app.get("/collections", { ...open, schema: { tags: ["Shop"], summary: "Visible collections" } }, async () => ({ data: await listCollections(ctx, ctx.db, { visible: true }) }));
  app.get("/collections/:slug", { ...open, schema: { tags: ["Shop"], summary: "One collection and its products", params: z.object({ slug }), querystring: z.object(paging) } }, async ({ params, query }) => {
    const [collection] = await listCollections(ctx, ctx.db, { visible: true, slug: params.slug });
    if (!collection) throw notFound("Collection");
    const { rows, total } = await listProducts(ctx.db, { ...query, collection: params.slug, status: "Live", color: [], size: [], fit: [], price: [] });
    return { data: { collection, products: rows.map((p) => publicProduct(ctx, p)) }, page: pageInfo(query.page, query.limit, total) };
  });

  app.get("/stories", { ...open, schema: { tags: ["Shop"], summary: "Published stories" } }, async () => ({ data: await listStories(ctx, { published: true }) }));
  app.get("/stories/:slug", { ...open, schema: { tags: ["Shop"], summary: "One story", params: z.object({ slug }) } }, async ({ params }) => {
    const [story] = await listStories(ctx, { published: true, slug: params.slug });
    if (!story) throw notFound("Story");
    return { data: { story } };
  });

  app.get("/banners", { ...open, schema: { tags: ["Shop"], summary: "Banners to show today, newest first" } }, async () => ({ data: await activeBanners(ctx) }));

  app.get("/settings", { ...open, schema: { tags: ["Shop"], summary: "Delivery, returns, support and ways to pay" } }, async () => {
    const { supportEmail, returnsWindowDays, maxQuantityPerLine, delivery } = await getSettings(ctx.db);
    return { data: { supportEmail, returnsWindowDays, maxQuantityPerLine, delivery, states: nigerianStates, payments: ctx.payments ? ["card", "transfer"] : ["transfer"] } };
  });
};
