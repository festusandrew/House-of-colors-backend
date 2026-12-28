import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createContext, stopOnSignal } from "./context-factory.ts";
import { canEmail } from "./lib/mailer.ts";
import { startJobs } from "./modules/jobs/runner.ts";

const config = loadConfig();
const ctx = createContext(config);
const app = await buildApp(ctx);
await app.listen({ host: config.HOST, port: config.PORT });
let lastUsed = Date.now();
app.server.on("request", (request) => { if (request.url !== "/health") lastUsed = Date.now(); });
const stopJobs = config.RUN_JOBS ? startJobs(ctx, config.DB_SLEEPS ? { lastUsed: () => lastUsed } : undefined) : async () => {};
if (!ctx.payments) ctx.log.warn("No Flutterwave key is set, so only bank transfers recorded by staff are offered.");
else if (config.FLUTTERWAVE_SECRET_KEY?.startsWith("FLWSECK_TEST")) ctx.log.warn("Flutterwave is in test mode, so no real money moves.");

if (!canEmail(config)) ctx.log.warn("No email service is set, so emails are printed here instead of sent.");

stopOnSignal(async () => { await app.close(); await stopJobs(); await ctx.close(); });
