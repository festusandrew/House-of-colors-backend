import { and, eq, sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Context } from "../../context.ts";
import { colorRequests, messages, products, subscribers } from "../../db/schema.ts";
import { invalid, notFound } from "../../lib/errors.ts";
import { email, optionalText, slug, text } from "../../lib/schemas.ts";
import { findProducts } from "../catalog/service.ts";
import { enqueue } from "../jobs/queue.ts";

const limited = { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } };

export const contentRoutes = (ctx: Context): FastifyPluginAsyncZod => async (app) => {
  // Double opt-in: nobody can sign someone else up, and the answer never says who is subscribed.
  app.post("/newsletter", { ...limited, schema: { tags: ["Contact"], summary: "Join the newsletter", body: z.object({ email }) } }, async ({ body }) => {
    await ctx.db.insert(subscribers).values(body).onConflictDoNothing();
    await enqueue(ctx.db, "newsletter-confirm", body);
    return { message: "Check your email to confirm." };
  });
  app.post("/newsletter/confirm", { ...limited, schema: { tags: ["Contact"], summary: "Confirm from the emailed link", body: z.object({ token: z.uuid() }) } }, async ({ body }) => {
    const rows = await ctx.db.update(subscribers).set({ confirmedAt: new Date() }).where(eq(subscribers.token, body.token)).returning({ email: subscribers.email });
    if (!rows.length) throw invalid("This link has expired. Sign up again to get a new one.");
    return { data: null };
  });
  app.post("/newsletter/unsubscribe", { ...limited, schema: { tags: ["Contact"], summary: "Leave the newsletter", body: z.object({ token: z.uuid() }) } }, async ({ body }) => {
    await ctx.db.delete(subscribers).where(eq(subscribers.token, body.token));
    return { data: null };
  });

  app.post("/contact", { ...limited, schema: { tags: ["Contact"], summary: "Send the store a message", body: z.object({
    name: text("Enter your name.", 120), email, orderId: optionalText(40), message: text("Write a message.", 5000),
  }) } }, async ({ body: { orderId, ...body } }, reply) => {
    await ctx.db.transaction(async (tx) => {
      const [row] = await tx.insert(messages).values({ ...body, orderNumber: orderId }).returning({ id: messages.id });
      await enqueue(tx, "contact-message", { messageId: row!.id });
    });
    return reply.code(201).send({ message: "Thanks. We’ve got your message." });
  });

  app.post("/products/:key/color-requests", { ...limited, schema: { tags: ["Contact"], summary: "Ask for a product in another colour", params: z.object({ key: slug }), body: z.object({
    color: text("Choose a colour.", 60), size: optionalText(10), email, note: optionalText(1000),
  }) } }, async ({ params, body: { size, ...body } }, reply) => {
    const [product] = await findProducts(ctx.db, and(eq(products.key, params.key), eq(products.status, "Live")));
    if (!product) throw notFound("Product");
    if (body.color.toLowerCase() === product.color.toLowerCase()) throw invalid(`${product.name} already comes in ${product.color}.`, { color: "Choose a different colour." });
    if (size && !product.variants.some((v) => v.size === size)) throw invalid(`${product.name} doesn’t come in ${size}.`, { size: "Choose one of its sizes." });
    // Asking again updates the first request and brings it back to the staff list. The answer is the same either way.
    await ctx.db.insert(colorRequests).values({ ...body, colorKey: body.color.toLowerCase(), size: size || null, productId: product.id }).onConflictDoUpdate({
      target: [colorRequests.productId, colorRequests.email, colorRequests.colorKey],
      set: { size: sql`excluded.size`, note: sql`excluded.note`, handledAt: null, createdAt: new Date() },
    });
    return reply.code(201).send({ message: "Thanks. We’ve got your request." });
  });
};
