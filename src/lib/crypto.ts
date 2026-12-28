import { hash, verify } from "@node-rs/argon2";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

// Argon2id at the settings OWASP recommends.
const options = { memoryCost: 19_456, timeCost: 2, parallelism: 1 };
export const hashPassword = (password: string) => hash(password, options);

const unknownAccount = hashPassword(randomBytes(16).toString("hex"));
/** Takes as long for an unknown account as a real one, so timing reveals nothing. */
export async function checkPassword(stored: string | null | undefined, password: string) {
  const matches = await verify(stored ?? (await unknownAccount), password);
  return Boolean(stored) && matches;
}

export const newToken = () => randomBytes(32).toString("base64url");
export const hashToken = (token: string) => createHash("sha256").update(token).digest();
export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Order number such as HOC-7K3MQ2XD. Random, so it does not reveal how many orders there are. */
export function newOrderNumber() {
  // No I, L, O, U, 0 or 1, which are easy to misread.
  const letters = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
  return `HOC-${Array.from({ length: 8 }, () => letters[randomInt(letters.length)]).join("")}`;
}

/** Compares two secrets without giving away, by how long it takes, how much of a guess was right. */
export const sameText = (a: string, b: string) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
