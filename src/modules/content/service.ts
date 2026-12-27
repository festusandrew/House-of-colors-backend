import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Context } from "../../context.ts";
import type { Executor } from "../../db/client.ts";
import { products, stories, type StorySection } from "../../db/schema.ts";
import { invalid, notFound } from "../../lib/errors.ts";
import { slugify } from "../../lib/schemas.ts";

export async function listStories(ctx: Context, filter: { published?: boolean; slug?: string } = {}, db: Executor = ctx.db) {
  const rows = await db.select().from(stories)
    .where(and(filter.published ? eq(stories.published, true) : undefined, filter.slug ? eq(stories.slug, filter.slug) : undefined)).orderBy(desc(stories.createdAt), stories.slug);
  return rows.map(({ id: _id, ...s }) => ({ ...s, image: ctx.storage.url(s.image), secondImage: ctx.storage.url(s.secondImage) }));
}

export type StoryInput = {
  title: string; kicker: string; summary: string; image: string; alt: string; secondImage: string; secondAlt: string;
  sections: StorySection[]; productKeys: string[]; published: boolean;
};

export async function saveStory(ctx: Context, tx: Executor, slug: string | null, input: StoryInput) {
  const [image, secondImage] = await ctx.storage.toPaths(tx, [input.image, input.secondImage]);
  if (input.productKeys.length && (await tx.$count(products, inArray(products.key, input.productKeys))) !== new Set(input.productKeys).size) {
    throw invalid("One of the chosen products no longer exists. Reload the page and try again.", { productKeys: "Choose from the current products." });
  }
  const values = { ...input, image: image!, secondImage: secondImage! };
  let saved = slug;
  if (slug) {
    const rows = await tx.update(stories).set(values).where(eq(stories.slug, slug)).returning({ id: stories.id });
    if (!rows.length) throw notFound("Story");
  } else {
    const base = slugify(input.title);
    const taken = new Set((await tx.select({ slug: stories.slug }).from(stories).where(sql`${stories.slug} ~ ${`^${base}(-[0-9]+)?$`}`)).map((s) => s.slug));
    saved = base;
    for (let n = 2; taken.has(saved); n++) saved = `${base}-${n}`;
    await tx.insert(stories).values({ ...values, slug: saved });
  }
  return (await listStories(ctx, { slug: saved! }, tx))[0]!;
}
