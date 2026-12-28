import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { connect } from "./db/client.ts";
import { staff } from "./db/schema.ts";
import { hashPassword } from "./lib/crypto.ts";
import { email as emailField, staffPassword, text } from "./lib/schemas.ts";

/** Makes the first owner account. Everyone else is invited from the admin. */
const url = process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:54329/house_of_colors";
let hidden = false;
const output = new Writable({ write(chunk, _encoding, done) { if (!hidden) process.stdout.write(chunk as Buffer); done(); } });
const prompt = createInterface({ input: process.stdin, output, terminal: true });
const ask = async (question: string, check: { safeParse(value: string): { success: boolean; data?: string; error?: { issues: { message: string }[] } } }, secret = false): Promise<string> => {
  for (;;) {
    if (secret) process.stdout.write(question);
    hidden = secret;
    const answer = await prompt.question(secret ? "" : question);
    hidden = false;
    if (secret) process.stdout.write("\n");
    const result = check.safeParse(answer);
    if (result.success) return result.data!;
    console.log(result.error!.issues[0]!.message);
  }
};

// Reaching an online database from home can take a while.
const { db, pool } = connect(url, 1, 30_000);
try {
  await pool.query("select 1").catch(() => { throw new Error("Can't reach the database. Start `pnpm dev` first, or set DATABASE_URL."); });
  const name = await ask("Name: ", text("Enter a name.", 120));
  const email = await ask("Email: ", emailField);
  const password = await ask("Password (at least 12 characters, hidden while you type): ", staffPassword, true);
  const [row] = await db.insert(staff).values({ name, email, role: "owner", passwordHash: await hashPassword(password) }).onConflictDoNothing().returning();
  console.log(row ? `${email} can now sign in as an owner.` : `${email} already has access. Use "Forgot password" in the admin to reset it.`);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  prompt.close();
  await pool.end();
}
