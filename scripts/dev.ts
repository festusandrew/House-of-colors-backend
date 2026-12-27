import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { runMigrations } from "../src/db/migrate.ts";
import { connect } from "../src/db/client.ts";
import { seed } from "../src/db/seed.ts";
import { startLocalDatabase } from "./local-db.ts";

/** Starts a local database if needed, brings it up to date, and runs the API with reload on save. */
if (existsSync(".env")) process.loadEnvFile(".env");
let url = process.env.DATABASE_URL;
let stopDatabase = async () => {};
if (!url) {
  const { server, url: address } = await startLocalDatabase(".data/postgres", 54329, true);
  await server.createDatabase("house_of_colors").catch((error: { code?: string }) => { if (error.code !== "42P04") throw error; });
  url = address("house_of_colors");
  stopDatabase = () => server.stop();
}
await runMigrations(url);
const { db, pool } = connect(url);
if (await seed(db)) console.log("Added the starting catalogue.");
await pool.end();

const api = spawn(process.execPath, ["--watch-path=src", "src/server.ts"], { stdio: "inherit", env: { ...process.env, DATABASE_URL: url } });
let stopping = false;
const stop = async () => { if (stopping) return; stopping = true; api.kill("SIGTERM"); await stopDatabase(); process.exit(0); };
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
api.on("exit", () => void stop());
