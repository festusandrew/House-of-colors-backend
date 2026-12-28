import { and, eq, gt, sql } from "drizzle-orm";
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomInt } from "node:crypto";
import type { Config } from "../config.ts";
import type { Context } from "../context.ts";
import type { Executor } from "../db/client.ts";
import { signInFailures, staff } from "../db/schema.ts";
import { sameText } from "./crypto.ts";
import { minutesFromNow } from "./dates.ts";
import { AppError } from "./errors.ts";

/** The second step of a staff sign-in: a 6-digit code from an authenticator app (TOTP, RFC 6238), or a recovery code. */

const LOCAL_KEY = "only for local development and tests, never online";
const keyFor = (config: Config, use: string) => Buffer.from(hkdfSync("sha256", config.SECRETS_KEY ?? LOCAL_KEY, "", `hoc two-step ${use}`, 32));

/** Encrypted, so a leaked copy of the database can't be used to make codes. Tied to one person, so it can't be moved to another. */
export function seal(config: Config, staffId: string, secret: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFor(config, "secret"), iv).setAAD(Buffer.from(staffId));
  return Buffer.concat([iv, cipher.update(secret), cipher.final(), cipher.getAuthTag()]);
}
export function unseal(config: Config, staffId: string, sealed: Buffer) {
  const decipher = createDecipheriv("aes-256-gcm", keyFor(config, "secret"), sealed.subarray(0, 12)).setAAD(Buffer.from(staffId));
  decipher.setAuthTag(sealed.subarray(-16));
  return Buffer.concat([decipher.update(sealed.subarray(12, -16)), decipher.final()]);
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/** How authenticator apps expect a secret to be written. */
export function base32(bytes: Buffer) {
  const bits = [...bytes].map((b) => b.toString(2).padStart(8, "0")).join("");
  return (bits.match(/.{1,5}/g) ?? []).map((five) => ALPHABET[parseInt(five.padEnd(5, "0"), 2)]).join("");
}

export const newSecret = () => randomBytes(20);
const stepAt = (time: number) => Math.floor(time / 30_000);
export function codeAt(secret: Buffer, step: number) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", secret).update(counter).digest();
  return String((mac.readUInt32BE(mac[19]! & 15) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
/** Which 30 seconds a code belongs to, allowing for a clock that is a little off. Null if it is wrong, or not newer than `after`. */
export function matchCode(secret: Buffer, code: string, after: number, now = Date.now()) {
  const step = stepAt(now);
  return [step - 1, step, step + 1].find((s) => s > after && sameText(codeAt(secret, s), code)) ?? null;
}

/** Ten codes for when the phone is lost. Each works once, and only a keyed hash is kept. */
export function newRecoveryCodes(config: Config) {
  const letters = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
  const codes = Array.from({ length: 10 }, () => Array.from({ length: 3 }, () => Array.from({ length: 4 }, () => letters[randomInt(letters.length)]).join("")).join("-"));
  return { codes, hashes: codes.map((code) => recoveryHash(config, code)) };
}
const recoveryHash = (config: Config, code: string) => createHmac("sha256", keyFor(config, "recovery")).update(code.toUpperCase().replace(/[^A-Z0-9]/g, "")).digest("hex");

const place = (staffId: string) => `staff-code:${staffId}`;
export const forgetCodeFailures = (db: Executor, staffId: string) => db.delete(signInFailures).where(eq(signInFailures.account, place(staffId)));

/**
 * Checks a code and uses it up. `pending` checks the app that is being set up, not the one in use.
 * Someone here already knows the password, so five wrong tries in 15 minutes is the limit wherever they come from.
 */
export async function useCode(ctx: Context, staffId: string, code: string, which: "current" | "pending" = "current") {
  // Failures are answers, not errors, so that the record of a wrong try is saved.
  const outcome = await ctx.db.transaction(async (tx) => {
    // Locked, so two requests can't use the same code or slip past the limit together.
    const [member] = await tx.select().from(staff).where(eq(staff.id, staffId)).for("update");
    const tries = await tx.$count(signInFailures, and(eq(signInFailures.account, place(staffId)), gt(signInFailures.at, minutesFromNow(-15))));
    if (tries >= 5) return "wait";
    const sealed = which === "pending" ? member!.totpPending : member!.totpSecret;
    const step = sealed && /^\d{6}$/.test(code) ? matchCode(unseal(ctx.config, staffId, sealed), code, which === "pending" ? 0 : Number(member!.totpLastStep ?? 0)) : null;
    if (step) {
      await tx.update(staff).set({ totpLastStep: step }).where(eq(staff.id, staffId));
      return "app";
    }
    const hash = recoveryHash(ctx.config, code);
    if (which === "current" && member!.recoveryCodes.includes(hash)) {
      await tx.update(staff).set({ recoveryCodes: sql`array_remove(${staff.recoveryCodes}, ${hash})` }).where(eq(staff.id, staffId));
      return "recovery";
    }
    await tx.insert(signInFailures).values({ account: place(staffId) });
    return "wrong";
  });
  if (outcome === "wait") throw new AppError(429, "too_many_tries", "Too many wrong codes. Wait 15 minutes, then try again.");
  if (outcome === "wrong") throw new AppError(400, "wrong_code", "That code didn’t work. Wait for the next one and try again.", { code: "That code didn’t work. Wait for the next one and try again." });
  return outcome;
}

/** Back to how it was before two-step sign-in was set up. They set it up again the next time they sign in. */
export const clearTwoStep = { totpSecret: null, totpPending: null, totpLastStep: null, recoveryCodes: [] as string[] };
