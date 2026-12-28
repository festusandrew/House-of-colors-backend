import { eq } from "drizzle-orm";
import { connect } from "./db/client.ts";
import { sessions, staff } from "./db/schema.ts";
import { email as emailField } from "./lib/schemas.ts";
import { clearTwoStep, forgetCodeFailures } from "./lib/two-step.ts";

/** For an only owner who has lost both their phone and their recovery codes. Other staff are reset from Admin > Staff. */
const url = process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:54329/house_of_colors";
const email = emailField.safeParse(process.argv[2] ?? "");
if (!email.success) {
  console.error("Add the email address, such as: pnpm staff:reset-two-step you@example.com");
  process.exit(1);
}
const { db, pool } = connect(url, 1, 30_000);
try {
  await pool.query("select 1").catch(() => { throw new Error("Can't reach the database. Start `pnpm dev` first, or set DATABASE_URL."); });
  const [member] = await db.update(staff).set(clearTwoStep).where(eq(staff.email, email.data)).returning();
  if (!member) throw new Error(`Nobody on the staff list has the address ${email.data}.`);
  await db.delete(sessions).where(eq(sessions.staffId, member.id));
  await forgetCodeFailures(db, member.id);
  console.log(`${member.email} is signed out everywhere, and sets up two-step sign-in again the next time they sign in.`);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
