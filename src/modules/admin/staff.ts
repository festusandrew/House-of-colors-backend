import { and, asc, desc, eq, isNull } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Context } from "../../context.ts";
import { auditLog, linkTokens, staff, staffRoles } from "../../db/schema.ts";
import { hashPassword } from "../../lib/crypto.ts";
import { conflict, notFound } from "../../lib/errors.ts";
import { roles } from "../../lib/permissions.ts";
import { email, pageInfo, paging, staffPassword, text, token } from "../../lib/schemas.ts";
import { checkSignIn, endSessions, forgetFailures, signIn, signOut, useLink, type StaffMember } from "../../lib/sessions.ts";
import { visitorIp } from "../../lib/visitor.ts";
import { enqueue } from "../jobs/queue.ts";
import { audit } from "./audit.ts";

const me = (s: StaffMember) => ({ name: s.name, email: s.email, role: s.role, permissions: roles[s.role] });
const view = (s: StaffMember) => ({ id: s.id, name: s.name, email: s.email, role: s.role, status: s.disabledAt ? "Disabled" : s.passwordHash ? "Active" : "Invited", createdAt: s.createdAt });
const strict = { rateLimit: { max: 10, timeWindow: "1 minute" } };
const open = { config: { permission: "none" as const, ...strict } };
const owners = { config: { permission: "staff" as const } };
const tags = ["Admin: staff"];

export const staffRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  app.post("/sign-in", { ...open, schema: { tags, summary: "Sign in to the admin", body: z.object({ email, password: z.string().min(1, "Enter your password.").max(128) }) } }, async (request, reply) => {
    const [member] = await ctx.db.select().from(staff).where(and(eq(staff.email, request.body.email), isNull(staff.disabledAt)));
    await checkSignIn(ctx, "staff", request.body.email, visitorIp(ctx.config, request), request.body.password, member?.passwordHash);
    await signIn(ctx, reply, "staff", member!.id);
    await audit(ctx.db, member!, "signed in", member!.email);
    return { data: me(member!) };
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
