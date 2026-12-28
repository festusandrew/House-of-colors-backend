import { sql } from "drizzle-orm";
import { fileURLToPath } from "node:url";
import { connect, type Db } from "./client.ts";
import { collectionProducts, collections, products, sizes, staff, stories, variants } from "./schema.ts";
import * as data from "./seed-data.ts";

/** Fills an empty database with the website's starting catalogue. Does nothing once there are products or staff, so
 * a shop that has removed every product does not get these back. */
export async function seed(db: Db) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(4815162343)`);
    if ((await tx.$count(products)) || (await tx.$count(staff))) return false;
    const day = 86_400_000;
    const saved = await tx.insert(collections).values(data.collections.map((c, position) => ({ ...c, position, visible: true }))).returning();
    for (const [position, { sizes: offered, collections: names, ...p }] of data.products.entries()) {
      const searchText = [p.name, p.subtitle, p.category, p.color, p.fit, p.description, ...names].join(" ").toLowerCase();
      const [row] = await tx.insert(products).values({ ...p, position, searchText, status: "Live", createdAt: new Date(Date.now() - position * day) }).returning();
      // Stock starts untracked, so nothing shows as sold out until someone enters real numbers.
      await tx.insert(variants).values(offered.map((size) => ({ productId: row!.id, size, position: (sizes as readonly string[]).indexOf(size), stock: null })));
      const members = saved.filter((c) => names.includes(c.name));
      if (members.length) await tx.insert(collectionProducts).values(members.map((c) => ({ collectionId: c.id, productId: row!.id })));
    }
    await tx.insert(stories).values(data.stories.map((s, i) => ({ ...s, published: true, createdAt: new Date(Date.now() - i * day) })));
    return true;
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
  const { db, pool } = connect(process.env.DATABASE_URL);
  console.log((await seed(db)) ? "Added the starting catalogue." : "The shop is already set up, so nothing was added.");
  await pool.end();
}
