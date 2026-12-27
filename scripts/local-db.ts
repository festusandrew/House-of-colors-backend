import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createServer } from "node:net";
import EmbeddedPostgres from "embedded-postgres";

/** Starts a private Postgres for development or tests, reachable only from this computer. */
export async function startLocalDatabase(folder: string, port: number, persistent: boolean) {
  const databaseDir = resolve(folder);
  const errors: string[] = [];
  const server = new EmbeddedPostgres({
    databaseDir, port, persistent, user: "postgres", password: "postgres", authMethod: "scram-sha-256",
    initdbFlags: ["--encoding=UTF8", "--locale=C"], postgresFlags: ["-c", "listen_addresses=127.0.0.1"],
    onLog: (message) => errors.push(String(message)), onError: (message) => errors.push(String(message)),
  });
  try {
    if (!existsSync(`${databaseDir}/PG_VERSION`)) await server.initialise();
    await server.start();
  } catch (error) {
    throw new Error(`The local database didn't start.\n${errors.slice(-10).join("\n")}`, { cause: error });
  }
  return { server, url: (name: string) => `postgres://postgres:postgres@127.0.0.1:${port}/${name}` };
}

export const freePort = () => new Promise<number>((done, fail) => {
  const probe = createServer().once("error", fail).listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => done(port));
  });
});
