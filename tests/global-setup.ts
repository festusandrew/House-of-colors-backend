import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";
import { freePort, startLocalDatabase } from "../scripts/local-db.ts";
import { connect } from "../src/db/client.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { seed } from "../src/db/seed.ts";

declare module "vitest" { interface ProvidedContext { postgres: string } }

/** One throwaway Postgres for the run, with a filled database that each test file copies. */
export default async function setup(project: TestProject) {
  const folder = await mkdtemp(join(tmpdir(), "hoc-test-"));
  const { server, url } = await startLocalDatabase(join(folder, "db"), await freePort(), true);
  await server.createDatabase("template");
  await runMigrations(url("template"));
  const { db, pool } = connect(url("template"));
  await seed(db);
  await pool.end();
  project.provide("postgres", url("postgres"));
  return async () => { await server.stop(); await rm(folder, { recursive: true, force: true }); };
}
