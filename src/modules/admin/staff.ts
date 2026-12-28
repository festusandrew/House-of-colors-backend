import { and, asc, desc, eq, isNull } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Context } from "../../context.ts";
import { auditLog, linkTokens, staff, staffRoles } from "../../db/schema.ts";
import { hashPassword } from "../../lib/crypto.ts";
import { AppError, conflict, notFound } from "../../lib/errors.ts";
import { roles } from "../../lib/permissions.ts";
import { email, pageInfo, paging, staffPassword, text, token } from "../../lib/schemas.ts";
import { checkSignIn, endSessions, forgetFailures, signIn, signOut, useLink, type StaffMember } from "../../lib/sessions.ts";
import { base32, clearTwoStep, forgetCodeFailures, newRecoveryCodes, newSecret, seal, useCode } from "../../lib/two-step.ts";
import { visitorIp } from "../../lib/visitor.ts";
import { enqueue } from "../jobs/queue.ts";
import { audit } from "./audit.ts";

const me = (s: StaffMember) => ({ name: s.name, email: s.email, role: s.role, permissions: roles[s.role], recoveryCodesLeft: s.recoveryCodes.length });
const view = (s: StaffMember) => ({ id: s.id, name: s.name, email: s.email, role: s.role, status: s.disabledAt ? "Disabled" : s.passwordHash ? "Active" : "Invited", twoStep: Boolean(s.totpSecret), createdAt: s.createdAt });
const strict = { rateLimit: { max: 10, timeWindow: "1 minute" } };
const open = { config: { permission: "none" as const, ...strict } };
/** Open to someone who has given their password but not yet a code. */
const halfWay = { config: { permission: "any" as const, beforeSecondStep: true, ...strict } };
const signedIn = { config: { permission: "any" as const, ...strict } };
const code = z.string({ error: "Enter the code." }).trim().min(1, "Enter the code.").max(40).transform((v) => v.replace(/\s/g, ""));
const owners = { config: { permission: "staff" as const } };
const tags = ["Admin: staff"];

export const staffRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  app.post("/sign-in", { ...open, schema: { tags, summary: "First step: check the password. Then give a code, or set up an app if they have none.", body: z.object({ email, password: z.string().min(1, "Enter your password.").max(128) }) } }, async (request, reply) => {
    const [member] = await ctx.db.select().from(staff).where(and(eq(staff.email, request.body.email), isNull(staff.disabledAt)));
    await checkSignIn(ctx, "staff", request.body.email, visitorIp(ctx.config, request), request.body.password, member?.passwordHash);
    await signIn(ctx, reply, "staff", member!.id);
    return { data: { next: member!.totpSecret ? "code" as const : "setup" as const } };
  });
  /** Swaps a session that is half signed in for a full one, with a new token. */
  const finishSignIn = async (request: FastifyRequest, reply: FastifyReply) => {
    await signOut(ctx, request, reply, "staff");
    await signIn(ctx, reply, "staff", request.staff.id, true);
    const [member] = await ctx.db.select().from(staff).where(eq(staff.id, request.staff.id));
    return me(member!);
  };
  app.post("/two-step/code", { ...halfWay, schema: { tags, summary: "Second step: a code from the app, or a recovery code", body: z.object({ code }) } }, async (request, reply) => {
    const used = await useCode(ctx, request.staff.id, request.body.code).catch(async (error: unknown) => {
      // Someone knew the password but not the code, which an owner may want to know about.
      if (error instanceof AppError && error.code === "wrong_code") await audit(ctx.db, request.staff, "gave a wrong sign-in code", request.staff.email);
      throw error;
    });
    const data = await finishSignIn(request, reply);
    await audit(ctx.db, request.staff, used === "recovery" ? "signed in with a recovery code" : "signed in", request.staff.email);
    return { data };
  });

  // ---- Setting up an authenticator app
  /** Until an app is set up, a password is enough to add one. After that, changing it needs a full sign-in. */
  const mayChange = (request: FastifyRequest) => { if (request.staff.totpSecret && !request.secondStep) throw new AppError(403, "not_allowed", "Enter a code from your authenticator app first."); };
  app.post("/two-step/setup", { ...halfWay, schema: { tags, summary: "Start adding an authenticator app. Moving to a new one needs a current code.", body: z.object({ code: code.optional() }) } }, async (request) => {
    mayChange(request);
    if (request.staff.totpSecret) await useCode(ctx, request.staff.id, request.body.code ?? "");
    const secret = newSecret();
    await ctx.db.update(staff).set({ totpPending: seal(ctx.config, request.staff.id, secret) }).where(eq(staff.id, request.staff.id));
    const text = base32(secret);
    return { data: { secret: text, link: `otpauth://totp/${encodeURIComponent(`House of Colors:${request.staff.email}`)}?secret=${text}&issuer=${encodeURIComponent("House of Colors")}` } };
  });
  app.post("/two-step/enable", { ...halfWay, schema: { tags, summary: "Finish adding the app with its first code. Returns recovery codes, shown once.", body: z.object({ code }) } }, async (request, reply) => {
    mayChange(request);
    if (!request.staff.totpPending) throw conflict("Start again by scanning a new code.");
    await useCode(ctx, request.staff.id, request.body.code, "pending");
    const { codes, hashes } = newRecoveryCodes(ctx.config);
    await ctx.db.transaction(async (tx) => {
      // The same app that was just checked, in case another tab started over in between.
      const [row] = await tx.update(staff).set({ totpSecret: request.staff.totpPending, totpPending: null, recoveryCodes: hashes }).where(and(eq(staff.id, request.staff.id), eq(staff.totpPending, request.staff.totpPending!))).returning({ id: staff.id });
      if (!row) throw conflict("Start again by scanning a new code.");
      await endSessions(tx, "staff", request.staff.id);
      await audit(tx, request.staff, request.staff.totpSecret ? "moved two-step sign-in to a new app" : "set up two-step sign-in", request.staff.email);
    });
    return { data: { staff: await finishSignIn(request, reply), recoveryCodes: codes } };
  });
  app.post("/two-step/recovery-codes", { ...signedIn, schema: { tags, summary: "Replace the recovery codes. The old ones stop working.", body: z.object({ code }) } }, async (request) => {
    await useCode(ctx, request.staff.id, request.body.code);
    const { codes, hashes } = newRecoveryCodes(ctx.config);
    await ctx.db.update(staff).set({ recoveryCodes: hashes }).where(eq(staff.id, request.staff.id));
    await audit(ctx.db, request.staff, "made new recovery codes", request.staff.email);
    return { data: { recoveryCodes: codes } };
  });
  app.post("/sign-out", { config: { permission: "none" }, schema: { tags, summary: "Sign out" } }, async (request, reply) => {
    await signOut(ctx, request, reply, "staff");
    return { data: null };
  });
  app.get("/me", { config: { permission: "any" }, schema: { tags, summary: "Who is signed in, and what they may do" } }, async (request) => ({ data: me(request.staff) }));

  app.put("/password", { config: { permission: "any", ...strict }, schema: { tags, summary: "Change your password", body: z.object({ current: z.string().max(128), password: staffPassword }) } }, async (request) => {
    await checkSignIn(ctx, "staff", request.staff.email, visitorIp(ctx.config, request), request.body.current, request.staff.passwordHash);
    await ctx.db.update(staff).set({ passwordHash: await hashPassword(request.body.password) }).where(eq(staff.id, request.staff.id));
    await endSessions(ctx.db, "staff", request.staff.id, request);
    return { data: null };
  });
  app.post("/password/forgot", { ...open, schema: { tags, summary: "Email a reset link", body: z.object({ email }) } }, async ({ body }) => {
    await enqueue(ctx.db, "staff-link", { email: body.email, purpose: "reset" });
    return { message: "If that email belongs to a staff member, a reset link is on its way." };
  });
  app.post("/password/set", { ...open, schema: { tags, summary: "Choose a password from an invite or reset link", body: z.object({ token, password: staffPassword }) } }, async ({ body }) => {
    const passwordHash = await hashPassword(body.password);
    await ctx.db.transaction(async (tx) => {
      const { staffId } = await useLink(tx, body.token, "staff-password");
      const [member] = await tx.update(staff).set({ passwordHash }).where(eq(staff.id, staffId!)).returning();
      await forgetFailures(tx, "staff", member!.email);
      await tx.delete(linkTokens).where(eq(linkTokens.staffId, staffId!));
      await endSessions(tx, "staff", staffId!);
    });
    return { data: null };
  });

  app.get("/staff", { ...owners, schema: { tags, summary: "Everyone with access" } }, async () => ({ data: (await ctx.db.select().from(staff).orderBy(asc(staff.name))).map(view) }));
  app.post("/staff", { ...owners, schema: { tags, summary: "Invite someone", body: z.object({ name: text("Enter their name.", 120), email, role: z.enum(staffRoles) }) } }, async (request, reply) => {
    const member = await ctx.db.transaction(async (tx) => {
      const [row] = await tx.insert(staff).values(request.body).onConflictDoNothing().returning();
      if (!row) throw conflict("Someone with that email already has access.", { email: "Already on the staff list." });
      await enqueue(tx, "staff-link", { email: row.email, purpose: "invite" });
      await audit(tx, request.staff, "invited", row.email, { role: row.role });
      return row;
    });
    return reply.code(201).send({ data: view(member) });
  });
  app.post("/staff/:id/invite", { ...owners, schema: { tags, summary: "Send the invite again", params: z.object({ id: z.uuid() }) } }, async (request) => {
    const [member] = await ctx.db.select().from(staff).where(eq(staff.id, request.params.id));
    if (!member) throw notFound("Staff member");
    if (member.passwordHash) throw conflict(`${member.name} has already set a password.`);
    await enqueue(ctx.db, "staff-link", { email: member.email, purpose: "invite" });
    return { data: null };
  });
  app.post("/staff/:id/two-step/reset", { ...owners, schema: { tags, summary: "For someone who lost their phone and recovery codes. They set up an app again at their next sign-in.", params: z.object({ id: z.uuid() }) } }, async (request) => {
    if (request.params.id === request.staff.id) throw conflict("Move your own two-step sign-in to a new app in Settings.");
    await ctx.db.transaction(async (tx) => {
      const [member] = await tx.update(staff).set(clearTwoStep).where(eq(staff.id, request.params.id)).returning();
      if (!member) throw notFound("Staff member");
      await endSessions(tx, "staff", member.id);
      await forgetCodeFailures(tx, member.id);
      await audit(tx, request.staff, "reset two-step sign-in", member.email);
    });
    return { data: null };
  });
  app.patch("/staff/:id", { ...owners, schema: { tags, summary: "Change a role, or turn access off or on", params: z.object({ id: z.uuid() }),
    body: z.object({ name: text("Enter their name.", 120).optional(), role: z.enum(staffRoles).optional(), disabled: z.boolean().optional() }) } }, async (request) => {
    const { disabled, ...changes } = request.body;
    const member = await ctx.db.transaction(async (tx) => {
      // All owners are locked, so two owners cannot remove each other at the same moment.
      const locked = await tx.select().from(staff).where(and(eq(staff.role, "owner"), isNull(staff.disabledAt))).orderBy(asc(staff.id)).for("update");
      const [before] = await tx.select().from(staff).where(eq(staff.id, request.params.id));
      if (!before) throw notFound("Staff member");
      const losesOwner = before.role === "owner" && !before.disabledAt && (disabled || (changes.role && changes.role !== "owner"));
      // Someone who has not set a password yet cannot be the only owner.
      if (losesOwner && !locked.some((o) => o.id !== before.id && o.passwordHash)) throw conflict("The store needs at least one owner. Make someone else an owner first.");
      const [row] = await tx.update(staff).set({ ...changes, ...(disabled === undefined ? {} : { disabledAt: disabled ? new Date() : null }), name: changes.name ?? before.name }).where(eq(staff.id, before.id)).returning();
      if (disabled) {
        await endSessions(tx, "staff", before.id);
        await tx.delete(linkTokens).where(eq(linkTokens.staffId, before.id));
      }
      await audit(tx, request.staff, "changed access", before.email, request.body);
      return row!;
    });
    return { data: view(member) };
  });

  app.get("/audit", { ...owners, schema: { tags, summary: "Who changed what, newest first", querystring: z.object(paging) } }, async ({ query: { page, limit } }) => {
    const [rows, total] = await Promise.all([
      ctx.db.select({ staff: auditLog.staffEmail, action: auditLog.action, target: auditLog.target, details: auditLog.details, at: auditLog.at }).from(auditLog).orderBy(desc(auditLog.id)).limit(limit).offset((page - 1) * limit),
      ctx.db.$count(auditLog),
    ]);
    return { data: rows, page: pageInfo(page, limit, total) };
  });
};
