import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { direct } from "./client.ts";

/** Applies new files in drizzle/. Safe to run from several servers at once. */
export async function runMigrations(url: string) {
  const client = new pg.Client({ connectionString: direct(url) });
  await client.connect();
  try {
    await client.query("select pg_advisory_lock(4815162342)");
    await migrate(drizzle(client), { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  } finally {
    await client.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
  await runMigrations(process.env.DATABASE_URL);
  console.log("Database is up to date.");
}
