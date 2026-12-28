import { loadConfig } from "./config.ts";
import { connect } from "./db/client.ts";
import { runMigrations } from "./db/migrate.ts";
import { seed } from "./db/seed.ts";

/** For hosts with no separate step before a new version starts: gets the database ready, then runs the server. */
const { DATABASE_URL } = loadConfig();
await runMigrations(DATABASE_URL);
const { db, pool } = connect(DATABASE_URL, 1);
if (await seed(db)) console.log("Added the starting catalogue.");
await pool.end();
await import("./server.ts");
