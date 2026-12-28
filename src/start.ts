import { loadConfig } from "./config.ts";
import { connect } from "./db/client.ts";
import { runMigrations } from "./db/migrate.ts";
import { moveDatabase } from "./db/move.ts";
import { seed } from "./db/seed.ts";

/** For hosts with no separate step before a new version starts: gets the database ready, then runs the server. */
const { DATABASE_URL, MOVE_FROM_DATABASE_URL } = loadConfig();
await runMigrations(DATABASE_URL);
if (MOVE_FROM_DATABASE_URL) {
  const moved = await moveDatabase(MOVE_FROM_DATABASE_URL, DATABASE_URL);
  console.log(moved ? `Moved everything from the old database: ${JSON.stringify(moved.counts)}` : "This database is already in use, so nothing was moved.");
  // By then the host has stopped the version that used the old one.
  if (moved) setTimeout(() => void moved.release(), 5 * 60_000).unref();
}
const { db, pool } = connect(DATABASE_URL, 1);
if (await seed(db)) console.log("Added the starting catalogue.");
await pool.end();
await import("./server.ts");
