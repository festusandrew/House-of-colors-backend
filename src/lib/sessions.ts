import { and, eq, gt, isNull, ne, sql } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Context } from "../context.ts";
import type { Executor } from "../db/client.ts";
import { customers, linkTokens, sessions, signInFailures, staff } from "../db/schema.ts";
import { checkPassword, hashToken, newToken } from "./crypto.ts";
import { minutesFromNow } from "./dates.ts";
import { AppError, invalid } from "./errors.ts";

export type Customer = typeof customers.$inferSelect;
export type StaffMember = typeof staff.$inferSelect;
type Kind = "customer" | "staff";

const kinds = {
  customer: { cookie: "hoc_session", path: "/api", minutes: 30 * 1440 },
  // Staff sessions are short, and their cookie is only sent to admin routes.
  staff: { cookie: "hoc_staff", path: "/api/admin", minutes: 12 * 60 },
} as const;

const cookieOptions = (ctx: Context, kind: Kind) => ({ path: kinds[kind].path, httpOnly: true, sameSite: "lax" as const, secure: ctx.config.PUBLIC_API_URL.startsWith("https://") });

/** Staff who have only given their password get a few minutes to give a code. */
const HALF_WAY_MINUTES = 15;

export async function signIn(ctx: Context, reply: FastifyReply, kind: Kind, id: string, secondStep = false) {
  const token = newToken();
  const { cookie } = kinds[kind];
  const minutes = kind === "staff" && !secondStep ? HALF_WAY_MINUTES : kinds[kind].minutes;
  await ctx.db.insert(sessions).values({ tokenHash: hashToken(token), expiresAt: minutesFromNow(minutes), secondStep, ...(kind === "staff" ? { staffId: id } : { customerId: id }) });
  reply.setCookie(cookie, token, { ...cookieOptions(ctx, kind), maxAge: minutes * 60 });
}

export async function signOut(ctx: Context, request: FastifyRequest, reply: FastifyReply, kind: Kind) {
  const token = request.cookies[kinds[kind].cookie];
  if (token) await ctx.db.delete(sessions).where(eq(sessions.tokenHash, hashToken(token)));
  reply.clearCookie(kinds[kind].cookie, cookieOptions(ctx, kind));
}

/** Signs out everywhere, or everywhere but the current device. */
export async function endSessions(db: Executor, kind: Kind, id: string, except?: FastifyRequest) {
  const token = except?.cookies[kinds[kind].cookie];
  await db.delete(sessions).where(and(eq(kind === "staff" ? sessions.staffId : sessions.customerId, id), token ? ne(sessions.tokenHash, hashToken(token)) : undefined));
}

export async function currentCustomer(ctx: Context, request: FastifyRequest): Promise<Customer | null> {
  const token = request.cookies[kinds.customer.cookie];
  if (!token) return null;
  const [row] = await ctx.db.select({ customer: customers }).from(sessions).innerJoin(customers, eq(customers.id, sessions.customerId))
    .where(and(eq(sessions.tokenHash, hashToken(token)), gt(sessions.expiresAt, new Date())));
  return row?.customer ?? null;
}

export async function needCustomer(ctx: Context, request: FastifyRequest) {
  const customer = await currentCustomer(ctx, request);
  if (!customer) throw new AppError(401, "sign_in", "Sign in to continue.");
  return customer;
}

/** `secondStep` is false for someone who has only given their password. They may do nothing but give a code. */
export async function currentStaff(ctx: Context, request: FastifyRequest): Promise<{ staff: StaffMember; secondStep: boolean } | null> {
  const token = request.cookies[kinds.staff.cookie];
  if (!token) return null;
  const [row] = await ctx.db.select({ staff, secondStep: sessions.secondStep }).from(sessions).innerJoin(staff, eq(staff.id, sessions.staffId))
    .where(and(eq(sessions.tokenHash, hashToken(token)), gt(sessions.expiresAt, new Date()), isNull(staff.disabledAt)));
  return row ?? null;
}

/**
 * Checks a password, with limits on guessing: a few tries from one place, and
 * more in total, so a stranger cannot easily lock someone out of their account.
 */
export async function checkSignIn(ctx: Context, kind: Kind, email: string, ip: string, password: string, stored: string | null | undefined) {
  const account = `${kind}:${email}`;
  const place = `${account}|${ip}`;
  const since = gt(signInFailures.at, minutesFromNow(-15));
  const [counts] = await ctx.db.select({
    here: sql<number>`count(*) filter (where ${signInFailures.account} = ${place})::int`, total: sql<number>`count(*) filter (where ${signInFailures.account} = ${account})::int`,
  }).from(signInFailures).where(and(since, sql`${signInFailures.account} in (${place}, ${account})`));
  if (counts!.here >= 8 || counts!.total >= 60) throw new AppError(429, "too_many_tries", "Too many tries. Wait 15 minutes, or reset your password.");
  if (await checkPassword(stored, password)) return;
  await ctx.db.insert(signInFailures).values([{ account }, { account: place }]);
  throw new AppError(401, "wrong_details", "That email and password don’t match.");
}

/** Lifts the limit on guessing. A new password means the old wrong tries no longer matter. */
export const forgetFailures = (db: Executor, kind: Kind, email: string) =>
  db.delete(signInFailures).where(sql`${signInFailures.account} = ${`${kind}:${email}`} or starts_with(${signInFailures.account}, ${`${kind}:${email}|`})`);

/** Uses up a link from an email. Deleting it in one step means it can only work once. */
export async function useLink(db: Executor, token: string, purpose: typeof linkTokens.$inferSelect.purpose) {
  const [row] = await db.delete(linkTokens).where(and(eq(linkTokens.tokenHash, hashToken(token)), eq(linkTokens.purpose, purpose), gt(linkTokens.expiresAt, new Date()))).returning();
  if (!row) throw invalid("This link has expired or has already been used. Ask for a new one.");
  return row;
}
