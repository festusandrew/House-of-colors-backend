import { and, eq, isNull, lt, lte, sql } from "drizzle-orm";
import type { Context } from "../../context.ts";
import { jobs, linkTokens, sessions, signInFailures, subscribers } from "../../db/schema.ts";
import { minutesFromNow } from "../../lib/dates.ts";
import { describeError } from "../../lib/log.ts";
import { expireUnpaidOrders } from "../orders/service.ts";
import { followUpRefunds } from "../payments/service.ts";
import { handlers } from "./handlers.ts";
import type { Jobs } from "./queue.ts";

const MAX_ATTEMPTS = 8;

/**
 * Takes one due job. SKIP LOCKED lets many servers share the queue. Moving
 * run_at forward hides the job while it runs, and brings it back by itself if
 * this server stops half way.
 */
async function claim(ctx: Context) {
  return ctx.db.transaction(async (tx) => {
    const [job] = await tx.select().from(jobs).where(and(lte(jobs.runAt, new Date()), isNull(jobs.failedAt))).orderBy(jobs.runAt).limit(1).for("update", { skipLocked: true });
    if (!job) return null;
    await tx.update(jobs).set({ runAt: minutesFromNow(5), attempts: job.attempts + 1 }).where(eq(jobs.id, job.id));
    return { ...job, attempts: job.attempts + 1 };
  });
}

/** Runs everything that is due, one at a time. Returns how many ran. */
export async function runDueJobs(ctx: Context, keepGoing = () => true) {
  let count = 0;
  for (; keepGoing(); count++) {
    const job = await claim(ctx);
    if (!job) break;
    try {
      const handler = handlers[job.kind as keyof Jobs] as ((ctx: Context, payload: unknown) => Promise<void>) | undefined;
      if (!handler) throw new Error(`No handler for ${job.kind}`);
      await handler(ctx, job.payload);
      await ctx.db.delete(jobs).where(eq(jobs.id, job.id));
    } catch (error) {
      const lastError = describeError(error).message;
      const gaveUp = job.attempts >= MAX_ATTEMPTS;
      ctx.log.error({ err: error, job: job.kind, id: String(job.id), attempts: job.attempts }, gaveUp ? "Job failed for good" : "Job failed, will retry");
      // Waits 1, 2, 4… minutes between tries.
      await ctx.db.update(jobs).set({ lastError, runAt: minutesFromNow(2 ** (job.attempts - 1)), failedAt: gaveUp ? new Date() : null }).where(eq(jobs.id, job.id));
    }
  }
  return count;
}

async function cleanUp(ctx: Context) {
  const now = new Date();
  await ctx.db.delete(sessions).where(lt(sessions.expiresAt, now));
  await ctx.db.delete(linkTokens).where(lt(linkTokens.expiresAt, now));
  await ctx.db.delete(signInFailures).where(lt(signInFailures.at, minutesFromNow(-60)));
  // Sign-ups nobody confirmed are not kept.
  await ctx.db.delete(subscribers).where(and(isNull(subscribers.confirmedAt), lt(subscribers.createdAt, sql`now() - interval '7 days'`)));
}

/** Repeats a task until stopped. A failure is logged and never ends the loop. */
function repeat(ctx: Context, everyMs: number, task: (keepGoing: () => boolean) => Promise<unknown>) {
  let running = true;
  let wake = () => {};
  const loop = (async () => {
    while (running) {
      await task(() => running).catch((error: unknown) => ctx.log.error({ err: error }, "Background work hit a problem"));
      if (running) await new Promise<void>((resolve) => { wake = resolve; setTimeout(resolve, everyMs); });
    }
  })();
  return async () => { running = false; wake(); await loop; };
}

/** Starts the background work and returns a function that stops it cleanly. */
export function startJobs(ctx: Context) {
  // Separate loops, so a slow payment provider cannot hold up emails.
  const stops = [
    repeat(ctx, 2_000, (keepGoing) => runDueJobs(ctx, keepGoing)),
    repeat(ctx, 60_000, () => expireUnpaidOrders(ctx)),
    repeat(ctx, 10 * 60_000, () => followUpRefunds(ctx)),
    repeat(ctx, 60 * 60_000, () => cleanUp(ctx)),
  ];
  return async () => { await Promise.all(stops.map((stop) => stop())); };
}
