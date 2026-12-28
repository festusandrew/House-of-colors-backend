import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PgColumn } from "drizzle-orm/pg-core";
import pg from "pg";
import * as schema from "./schema.ts";

/**
 * The address to connect to. Neon's dashboard offers its pooler first, which lacks the
 * locks and settings used here. "require" already means "verify-full" to this driver,
 * and saying so avoids a warning.
 */
export const direct = (url: string) => url.trim().replace(/-pooler(\.[^/?]*neon\.tech)/, "$1").replace(/([?&]sslmode=)require\b/, "$1verify-full");

export function connect(url: string, max = 10, connectionTimeoutMillis = 5_000) {
  const pool = new pg.Pool({
    connectionString: direct(url),
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis,
    // One stuck query must not hold a connection for ever.
    statement_timeout: 15_000,
    idle_in_transaction_session_timeout: 30_000,
  });
  // A dropped idle connection is replaced; without a listener it would crash the server.
  pool.on("error", (error) => console.error("Database connection lost:", error.message));
  return { pool, db: drizzle(pool, { schema }) };
}

export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** The database itself, or a transaction in progress. */
export type Executor = Db | Tx;

/**
 * A column with its table name, for subqueries inside select(). Drizzle writes
 * plain columns there without the table, so "id" could mean the wrong one.
 */
export const full = (column: PgColumn) => sql`${column.table}.${sql.identifier(column.name)}`;
