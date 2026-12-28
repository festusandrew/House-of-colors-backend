import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Context } from "../../context.ts";
import { bannerLayouts, bannerPlacements, bannerTones } from "../../db/schema.ts";
import { day, optionalText, text } from "../../lib/schemas.ts";
import { deleteBanner, listBanners, pauseBanner, saveBanner } from "../banners/service.ts";
import { audit } from "./audit.ts";

/** A page of the shop or a secure address. Nothing else, so a link can never run code. */
function isSafeLink(link: string) {
  if (link.startsWith("/")) return !/^\/[/\\]/.test(link) && !/[\s\\]/.test(link);
  return URL.canParse(link) && new URL(link).protocol === "https:";
}

const bannerBody = z.object({
  placement: z.enum(bannerPlacements), layout: z.enum(bannerLayouts).default("words"), tone: z.enum(bannerTones).default("ink"),
  title: text("Enter the main words.", 90), text: optionalText(200), button: optionalText(30),
  link: optionalText(500).refine((link) => !link || isSafeLink(link), "Use a page like /shop, or a full address starting with https://."),
  image: z.string().min(1).max(500).nullable().default(null), discountId: z.uuid().nullable().default(null),
  starts: day, ends: day.or(z.literal("")).default(""), paused: z.boolean().default(false),
}).superRefine((b, ctx) => {
  const fail = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
  if (b.placement !== "bar" && b.layout === "picture" && !b.image) fail("image", "Add the picture to show.");
  if (b.ends && b.ends < b.starts) fail("ends", "The end date must be on or after the start date.");
}).transform(({ ends, ...b }) => ({
  ...b, ends: ends || null,
  // The strip has no room for a photo, so choices that do not apply to it are cleared.
  ...(b.placement === "bar" ? { layout: "words" as const, image: null } : {}),
}));

export const adminBannerRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  // The same people who run discounts, because a banner can give away a code.
  const access = { config: { permission: "discounts" as const } };
  const tags = ["Admin: banners"];
  const byId = z.object({ id: z.uuid() });
  app.get("/banners", { ...access, schema: { tags, summary: "All banners, newest first" } }, async () => ({ data: await listBanners(ctx) }));
  app.post("/banners", { ...access, schema: { tags, summary: "Add a banner", body: bannerBody } }, async (request, reply) => {
    const banner = await ctx.db.transaction(async (tx) => {
      const saved = await saveBanner(ctx, tx, null, request.body);
      await audit(tx, request.staff, "added banner", saved.title, request.body);
      return saved;
    });
    return reply.code(201).send({ data: banner });
  });
  app.put("/banners/:id", { ...access, schema: { tags, summary: "Save a banner", params: byId, body: bannerBody } }, async (request) => ({
    data: await ctx.db.transaction(async (tx) => {
      const saved = await saveBanner(ctx, tx, request.params.id, request.body);
      await audit(tx, request.staff, "changed banner", saved.title, request.body);
      return saved;
    }),
  }));
  app.patch("/banners/:id", { ...access, schema: { tags, summary: "Pause or resume", params: byId, body: z.object({ paused: z.boolean() }) } }, async (request) => ({
    data: await ctx.db.transaction(async (tx) => {
      const saved = await pauseBanner(ctx, tx, request.params.id, request.body.paused);
      await audit(tx, request.staff, request.body.paused ? "paused banner" : "resumed banner", saved.title);
      return saved;
    }),
  }));
  app.delete("/banners/:id", { ...access, schema: { tags, summary: "Delete a banner", params: byId } }, async (request) => {
    await ctx.db.transaction(async (tx) => {
      const { title } = await deleteBanner(tx, request.params.id);
      await audit(tx, request.staff, "deleted banner", title);
    });
    return { data: null };
  });
};
