import type { FastifyBaseLogger } from "fastify";
import type { Config } from "./config.ts";
import type { Db } from "./db/client.ts";
import type { Mailer } from "./lib/mailer.ts";
import type { Storage } from "./lib/storage.ts";
import type { PaymentProvider } from "./modules/payments/provider.ts";

/** What every module needs. Built once at start-up, and replaced with stand-ins in tests. */
export type Context = {
  config: Config;
  db: Db;
  log: FastifyBaseLogger;
  mailer: Mailer;
  storage: Storage;
  /** Null until a Flutterwave key is set. */
  payments: PaymentProvider | null;
};
