import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Context } from "../../context.ts";
import { customers, favourites, linkTokens, orders, products } from "../../db/schema.ts";
import { hashPassword } from "../../lib/crypto.ts";
import { conflict, notFound } from "../../lib/errors.ts";
import { customerPassword, email, orderNumber, pageInfo, paging, phone, slug, text, token } from "../../lib/schemas.ts";
import { checkSignIn, currentCustomer, endSessions, forgetFailures, needCustomer, signIn, signOut, useLink, type Customer } from "../../lib/sessions.ts";
import { visitorIp } from "../../lib/visitor.ts";
import { findProducts, publicProduct } from "../catalog/service.ts";
import { enqueue } from "../jobs/queue.ts";
import { accountOrders, orderViews } from "../orders/service.ts";

const view = (c: Customer) => ({ email: c.email, firstName: c.firstName, lastName: c.lastName, phone: c.phone, emailVerified: Boolean(c.emailVerifiedAt) });
const strict = { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } };

export const accountRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  app.post("/account", { ...strict, schema: { tags: ["Account"], summary: "Create an account and sign in",
    body: z.object({ firstName: text("Enter your first name.", 80), lastName: text("Enter your last name.", 80), email, password: customerPassword }) } }, async (request, reply) => {
    const { password, ...details } = request.body;
    const passwordHash = await hashPassword(password);
    const customer = await ctx.db.transaction(async (tx) => {
      // Someone who ordered as a guest keeps the same record. Their old phone number is cleared and
      // their guest orders stay hidden, because nobody has yet shown that this email is theirs.
      const [row] = await tx.insert(customers).values({ ...details, passwordHash })
        .onConflictDoUpdate({ target: customers.email, set: { ...details, passwordHash, phone: "", emailVerifiedAt: null }, setWhere: isNull(customers.passwordHash) }).returning();
      if (!row) throw conflict("There’s already an account with that email. Sign in, or reset your password.", { email: "There’s already an account with this email." });
      await enqueue(tx, "customer-link", { email: details.email, purpose: "verify-email" });
      return row;
    });
    await signIn(ctx, reply, "customer", customer.id);
    return reply.code(201).send({ data: view(customer) });
  });

  app.post("/account/sign-in", { ...strict, schema: { tags: ["Account"], summary: "Sign in", body: z.object({ email, password: z.string().min(1, "Enter your password.").max(128) }) } }, async (request, reply) => {
    const [customer] = await ctx.db.select().from(customers).where(eq(customers.email, request.body.email));
    await checkSignIn(ctx, "customer", request.body.email, visitorIp(ctx.config, request), request.body.password, customer?.passwordHash);
    await signIn(ctx, reply, "customer", customer!.id);
    return { data: view(customer!) };
  });

  app.post("/account/sign-out", { schema: { tags: ["Account"], summary: "Sign out" } }, async (request, reply) => {
    await signOut(ctx, request, reply, "customer");
    return { data: null };
  });

  app.get("/account", { schema: { tags: ["Account"], summary: "Who is signed in, or null" } }, async (request) => {
    const customer = await currentCustomer(ctx, request);
    return { data: customer && view(customer) };
  });

  app.patch("/account", { schema: { tags: ["Account"], summary: "Change your details",
    body: z.object({ firstName: text("Enter your first name.", 80), lastName: text("Enter your last name.", 80), phone: phone.or(z.literal("")) }) } }, async (request) => {
    const me = await needCustomer(ctx, request);
    const [row] = await ctx.db.update(customers).set(request.body).where(eq(customers.id, me.id)).returning();
    return { data: view(row!) };
  });

  app.put("/account/password", { ...strict, schema: { tags: ["Account"], summary: "Change your password", body: z.object({ current: z.string().max(128), password: customerPassword }) } }, async (request) => {
    const me = await needCustomer(ctx, request);
    await checkSignIn(ctx, "customer", me.email, visitorIp(ctx.config, request), request.body.current, me.passwordHash);
    const passwordHash = await hashPassword(request.body.password);
    await ctx.db.update(customers).set({ passwordHash }).where(eq(customers.id, me.id));
    await endSessions(ctx.db, "customer", me.id, request);
    return { data: null };
  });

  // The answer is the same whether or not there is an account, and the work happens later, so it gives nothing away.
  app.post("/account/password/forgot", { ...strict, schema: { tags: ["Account"], summary: "Email a reset link", body: z.object({ email }) } }, async (request) => {
    await enqueue(ctx.db, "customer-link", { email: request.body.email, purpose: "reset-password" });
    return { message: "If there’s an account with that email, a reset link is on its way." };
  });

  app.post("/account/password/reset", { ...strict, schema: { tags: ["Account"], summary: "Choose a new password from a reset link", body: z.object({ token, password: customerPassword }) } }, async (request) => {
    const passwordHash = await hashPassword(request.body.password);
    await ctx.db.transaction(async (tx) => {
      const { customerId } = await useLink(tx, request.body.token, "reset-password");
      // Opening the link shows the address is theirs. Everyone who was signed in is signed out first.
      const [customer] = await tx.update(customers).set({ passwordHash, emailVerifiedAt: new Date() }).where(eq(customers.id, customerId!)).returning();
      await forgetFailures(tx, "customer", customer!.email);
      await tx.delete(linkTokens).where(eq(linkTokens.customerId, customerId!));
      await endSessions(tx, "customer", customerId!);
    });
    return { data: null };
  });

  app.post("/account/verify", { ...strict, schema: { tags: ["Account"], summary: "Confirm your email address", body: z.object({ token }) } }, async (request) => {
    // Signing in first stops a stranger who registered your address from having you confirm it for them.
    const me = await needCustomer(ctx, request);
    await ctx.db.transaction(async (tx) => {
      const { customerId } = await useLink(tx, request.body.token, "verify-email");
      if (customerId !== me.id) throw conflict("That link is for a different account. Sign in to that one first.");
      await tx.update(customers).set({ emailVerifiedAt: new Date() }).where(eq(customers.id, me.id));
    });
    return { data: null };
  });

  app.post("/account/verify/resend", { ...strict, schema: { tags: ["Account"], summary: "Send the confirmation email again" } }, async (request) => {
    const me = await needCustomer(ctx, request);
    await enqueue(ctx.db, "customer-link", { email: me.email, purpose: "verify-email" });
    return { data: null };
  });

  app.get("/account/orders", { schema: { tags: ["Account"], summary: "Your orders, newest first", querystring: z.object(paging) } }, async (request) => {
    const me = await needCustomer(ctx, request);
    const { page, limit } = request.query;
    const where = accountOrders(me);
    const [rows, total] = await Promise.all([
      ctx.db.select().from(orders).where(where).orderBy(desc(orders.placedAt)).limit(limit).offset((page - 1) * limit), ctx.db.$count(orders, where),
    ]);
    return { data: await orderViews(ctx, ctx.db, rows), page: pageInfo(page, limit, total) };
  });

  app.get("/account/orders/:number", { schema: { tags: ["Account"], summary: "One of your orders", params: z.object({ number: orderNumber }) } }, async (request) => {
    const me = await needCustomer(ctx, request);
    const rows = await ctx.db.select().from(orders).where(and(accountOrders(me), eq(orders.number, request.params.number)));
    if (!rows.length) throw notFound("Order");
    return { data: { order: (await orderViews(ctx, ctx.db, rows))[0] } };
  });

  const liveProduct = async (key: string) => {
    const [product] = await ctx.db.select({ id: products.id }).from(products).where(and(eq(products.key, key), eq(products.status, "Live")));
    if (!product) throw notFound("Product");
    return product;
  };
  app.get("/account/favourites", { schema: { tags: ["Account"], summary: "Your saved products, newest first" } }, async (request) => {
    const me = await needCustomer(ctx, request);
    const saved = await ctx.db.select({ key: products.key }).from(favourites).innerJoin(products, eq(products.id, favourites.productId))
      .where(and(eq(favourites.customerId, me.id), eq(products.status, "Live"))).orderBy(desc(favourites.createdAt)).limit(200);
    const found = saved.length ? await findProducts(ctx.db, inArray(products.key, saved.map((s) => s.key))) : [];
    return { data: saved.flatMap((s) => found.filter((p) => p.key === s.key)).map((p) => publicProduct(ctx, p)) };
  });
  app.put("/account/favourites/:key", { schema: { tags: ["Account"], summary: "Save a product", params: z.object({ key: slug }) } }, async (request) => {
    const me = await needCustomer(ctx, request);
    await ctx.db.insert(favourites).values({ customerId: me.id, productId: (await liveProduct(request.params.key)).id }).onConflictDoNothing();
    return { data: null };
  });
  app.delete("/account/favourites/:key", { schema: { tags: ["Account"], summary: "Remove a saved product", params: z.object({ key: slug }) } }, async (request) => {
    const me = await needCustomer(ctx, request);
    const [product] = await ctx.db.select({ id: products.id }).from(products).where(eq(products.key, request.params.key));
    if (product) await ctx.db.delete(favourites).where(and(eq(favourites.customerId, me.id), eq(favourites.productId, product.id)));
    return { data: null };
  });
};
