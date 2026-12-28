import { and, desc, eq, gte, isNull, lte, or } from "drizzle-orm";
import type { Context } from "../../context.ts";
import type { Executor } from "../../db/client.ts";
import { banners, discounts, media } from "../../db/schema.ts";
import { today } from "../../lib/dates.ts";
import { invalid, notFound } from "../../lib/errors.ts";
import { discountStatus, type Discount } from "../discounts/service.ts";

type Banner = typeof banners.$inferSelect;
export type BannerInput = Omit<Banner, "id" | "createdAt">;

/** Why a discount can't be used today, or null when it can. */
function discountProblem(discount: Discount) {
  const status = discountStatus(discount);
  if (status === "Scheduled") return `${discount.name} hasn’t started`;
  if (status !== "Active") return status === "Ended" ? `${discount.name} has ended` : `${discount.name} is paused`;
  return discount.usageLimit > 0 && discount.uses >= discount.usageLimit ? `${discount.name} has been used up` : null;
}

const find = (db: Executor) => db.select({ banner: banners, discount: discounts, width: media.width, height: media.height }).from(banners)
  .leftJoin(discounts, eq(discounts.id, banners.discountId)).leftJoin(media, eq(media.path, banners.image)).orderBy(desc(banners.createdAt), banners.id).$dynamic();
type Found = Awaited<ReturnType<typeof find>>[number];

const shown = (ctx: Context, { banner: b, discount, width, height }: Found) => ({
  id: b.id, placement: b.placement, layout: b.layout, tone: b.tone, title: b.title, text: b.text, button: b.button, link: b.link,
  image: b.image && ctx.storage.url(b.image),
  /** Known for uploaded photos, so the page can leave the right space for them. */
  imageSize: width && height ? { width, height } : null,
  /** What to type at checkout. Sales have no code, because their prices are already lower. */
  code: discount?.kind === "code" ? discount.name : null,
});

function forStaff(ctx: Context, found: Found) {
  const { banner, discount } = found;
  const status = discountStatus(banner);
  const problem = discount && discountProblem(discount);
  return {
    ...shown(ctx, found), discountId: banner.discountId, discount: discount?.name ?? null, starts: banner.starts, ends: banner.ends ?? "", paused: banner.paused,
    status: status === "Active" && problem ? "Hidden" as const : status, reason: status === "Active" ? problem : null,
  };
}

export const listBanners = async (ctx: Context) => (await find(ctx.db)).map((found) => forStaff(ctx, found));

export async function activeBanners(ctx: Context) {
  const day = today();
  const rows = await find(ctx.db).where(and(eq(banners.paused, false), lte(banners.starts, day), or(isNull(banners.ends), gte(banners.ends, day))));
  return rows.filter(({ discount }) => !discount || !discountProblem(discount)).map((found) => shown(ctx, found));
}

export async function saveBanner(ctx: Context, tx: Executor, id: string | null, input: BannerInput) {
  const image = input.image ? (await ctx.storage.toPaths(tx, [input.image]))[0]! : null;
  // The lock makes someone deleting this discount wait, so they are told about the banner.
  if (input.discountId && !(await tx.select({ id: discounts.id }).from(discounts).where(eq(discounts.id, input.discountId)).for("key share")).length) {
    throw invalid("That discount no longer exists. Reload the page and try again.", { discountId: "Choose from the current list." });
  }
  const values = { ...input, image };
  const [saved] = id ? await tx.update(banners).set(values).where(eq(banners.id, id)).returning({ id: banners.id }) : await tx.insert(banners).values(values).returning({ id: banners.id });
  if (!saved) throw notFound("Banner");
  return forStaff(ctx, (await find(tx).where(eq(banners.id, saved.id)))[0]!);
}

export async function pauseBanner(ctx: Context, tx: Executor, id: string, paused: boolean) {
  const [row] = await tx.update(banners).set({ paused }).where(eq(banners.id, id)).returning({ id: banners.id });
  if (!row) throw notFound("Banner");
  return forStaff(ctx, (await find(tx).where(eq(banners.id, id)))[0]!);
}

export async function deleteBanner(tx: Executor, id: string) {
  const [row] = await tx.delete(banners).where(eq(banners.id, id)).returning({ title: banners.title });
  if (!row) throw notFound("Banner");
  return row;
}
