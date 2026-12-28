import type { Executor } from "../../db/client.ts";
import { jobs } from "../../db/schema.ts";

/** Everything that happens after a change is saved, with the data each one needs. */
export type Jobs = {
  "order-email": { orderId: string; about: "placed" | "paid" | "sent" | "cancelled" };
  /** Tells the store someone bought something. */
  "order-alert": { orderId: string };
  "staff-alert": { orderNumber: string; message: string };
  refund: { paymentId: string; refundReference: string };
  "customer-link": { email: string; purpose: "verify-email" | "reset-password" };
  "staff-link": { email: string; purpose: "invite" | "reset" };
  "newsletter-confirm": { email: string };
  "contact-message": { messageId: string };
};

/** Adds a job inside the same transaction as the change, so neither happens without the other. */
export const enqueue = <K extends keyof Jobs>(db: Executor, kind: K, payload: Jobs[K]) => db.insert(jobs).values({ kind, payload });
