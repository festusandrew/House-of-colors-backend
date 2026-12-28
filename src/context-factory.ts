import type { Config } from "./config.ts";
import type { Context } from "./context.ts";
import { connect } from "./db/client.ts";
import { createLogger } from "./lib/log.ts";
import { createMailer } from "./lib/mailer.ts";
import { createStorage } from "./lib/storage.ts";
import { createFlutterwave } from "./modules/payments/flutterwave.ts";

/** Builds everything the server or the worker needs from the configuration. */
export function createContext(config: Config, overrides: Partial<Context> = {}): Context & { close: () => Promise<void> } {
  const log = overrides.log ?? createLogger(config.LOG_LEVEL);
  const { db, pool } = connect(config.DATABASE_URL, config.DB_POOL_MAX);
  return {
    config, db, log,
    mailer: createMailer(config, log),
    storage: createStorage(config, db),
    payments: config.FLUTTERWAVE_SECRET_KEY ? createFlutterwave({ secretKey: config.FLUTTERWAVE_SECRET_KEY, secretHash: config.FLUTTERWAVE_SECRET_HASH }) : null,
    ...overrides,
    close: () => pool.end(),
  };
}

/** Finishes what is in progress, then stops, when the host asks. */
export function stopOnSignal(stop: () => Promise<void>) {
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      setTimeout(() => process.exit(1), 25_000).unref();
      stop().then(() => process.exit(0), (error: unknown) => { console.error(error); process.exit(1); });
    });
  }
}
