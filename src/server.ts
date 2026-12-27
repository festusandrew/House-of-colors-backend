import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createContext, stopOnSignal } from "./context-factory.ts";
import { startJobs } from "./modules/jobs/runner.ts";

const config = loadConfig();
const ctx = createContext(config);
const app = await buildApp(ctx);
await app.listen({ host: config.HOST, port: config.PORT });
const stopJobs = config.RUN_JOBS ? startJobs(ctx) : async () => {};
if (!ctx.payments) ctx.log.warn("No Paystack key is set, so only bank transfers recorded by staff are offered.");

stopOnSignal(async () => { await app.close(); await stopJobs(); await ctx.close(); });
