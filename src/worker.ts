import { loadConfig } from "./config.ts";
import { createContext, stopOnSignal } from "./context-factory.ts";
import { startJobs } from "./modules/jobs/runner.ts";

/** Runs only background jobs. Use with RUN_JOBS=false on the web servers. */
const ctx = createContext(loadConfig());
const stopJobs = startJobs(ctx);
ctx.log.info("Worker started");
stopOnSignal(async () => { await stopJobs(); await ctx.close(); });
