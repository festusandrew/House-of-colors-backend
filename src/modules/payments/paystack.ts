import { createHmac, timingSafeEqual } from "node:crypto";
import { AppError } from "../../lib/errors.ts";

/** What orders need from a payment company. Write another one of these to switch or add providers. */
export type PaymentProvider = {
  start(payment: { reference: string; amount: number; email: string; method: "card" | "transfer"; returnUrl: string; orderNumber: string }): Promise<{ url: string }>;
  /** Asks the provider what happened. Never trust the shopper's browser for this. */
  check(reference: string): Promise<{ paid: boolean; amount: number }>;
  refund(payment: { reference: string; refundReference: string }): Promise<void>;
  /** How a refund went. "missing" means the provider never received it. */
  checkRefund(refundReference: string): Promise<"pending" | "done" | "failed" | "attention" | "missing">;
  /** The event in a webhook, or null when its signature is wrong. */
  readWebhook(body: Buffer, headers: Record<string, string | string[] | undefined>): PaymentEvent | null;
};
export type PaymentEvent =
  | { type: "paid"; reference: string; amount: number }
  | { type: "refund"; reference: string; amount: number; done: boolean; id: string }
  | { type: "other" };

const KOBO = 100;
const TOLERANCE_SECONDS = 300;

const sameHex = (expected: Buffer, given: string) => /^[0-9a-f]{128}$/i.test(given) && timingSafeEqual(expected, Buffer.from(given, "hex"));

/**
 * Checks that a webhook really came from Paystack. With a whsec_ signing secret,
 * only the newer Paystack-Signature header counts. Without one, the older
 * X-Paystack-Signature is checked against the secret key.
 */
export function isFromPaystack(body: Buffer, headers: Record<string, string | string[] | undefined>, secretKey: string, signingSecret?: string, now = Math.floor(Date.now() / 1000)) {
  if (!signingSecret) {
    const given = headers["x-paystack-signature"];
    return typeof given === "string" && sameHex(createHmac("sha512", secretKey).update(body).digest(), given);
  }
  const header = headers["paystack-signature"];
  if (typeof header !== "string") return false;
  const parts = header.split(",").map((part) => { const i = part.indexOf("="); return [part.slice(0, i).trim(), part.slice(i + 1).trim()] as const; });
  const times = parts.filter(([name]) => name === "t").map(([, value]) => value);
  const time = times[0];
  if (times.length !== 1 || !time || !/^\d+$/.test(time) || Math.abs(now - Number(time)) > TOLERANCE_SECONDS) return false;
  const expected = createHmac("sha512", signingSecret).update(`${time}.`).update(body).digest();
  // Each entry is v1=<key id>:<hex>. There are two while a secret is being replaced.
  return parts.some(([name, value]) => name === "v1" && sameHex(expected, value.slice(value.lastIndexOf(":") + 1)));
}

/** Refund events give the amount as a number or as text. */
const toNaira = (kobo: unknown) => Math.floor(Number(kobo ?? 0) / KOBO);

type Charge = { status?: string; reference?: string; amount?: number; currency?: string };

export function createPaystack(options: { secretKey: string; signingSecret?: string | undefined; baseUrl?: string }): PaymentProvider {
  const baseUrl = options.baseUrl ?? "https://api.paystack.co";

  /** `expected` lists refusals the caller treats as an answer (null) and not as a fault. */
  async function call<T>(method: "GET" | "POST", path: string, body?: unknown, expected: number[] = []): Promise<T | null> {
    let response: Response;
    try {
      response = await fetch(baseUrl + path, {
        method,
        headers: { Authorization: `Bearer ${options.secretKey}`, "Content-Type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (cause) {
      throw Object.assign(new AppError(502, "payment_unavailable", "We couldn’t reach the payment service. Please try again."), { cause });
    }
    if (expected.includes(response.status)) return null;
    const payload = (await response.json().catch(() => ({}))) as { status?: boolean; message?: string; data?: T };
    if (!response.ok || !payload.status || !payload.data) {
      throw Object.assign(new AppError(502, "payment_unavailable", "The payment service couldn’t do that. Please try again."), { cause: new Error(`Paystack ${response.status}: ${payload.message ?? "no message"}`) });
    }
    return payload.data;
  }

  return {
    async start({ reference, amount, email, method, returnUrl, orderNumber }) {
      const data = await call<{ authorization_url: string }>("POST", "/transaction/initialize", {
        reference, email, amount: amount * KOBO, currency: "NGN", callback_url: returnUrl,
        channels: [method === "card" ? "card" : "bank_transfer"], metadata: { order_number: orderNumber },
      });
      return { url: data!.authorization_url };
    },
    async check(reference) {
      const data = await call<Charge>("GET", `/transaction/verify/${encodeURIComponent(reference)}`, undefined, [400, 404]);
      // Null means Paystack has never heard of it, so nothing was paid.
      return { paid: data?.status === "success" && data.currency === "NGN", amount: Math.floor((data?.amount ?? 0) / KOBO) };
    },
    async refund({ reference, refundReference }) {
      await call("POST", "/refund", { transaction: reference, reference: refundReference }, [409]);
      // 409 means an earlier try with this reference already went through.
    },
    async checkRefund(refundReference) {
      const found = await call<{ status?: string }[]>("GET", `/refund?reference=${encodeURIComponent(refundReference)}`, undefined, [404]);
      const status = found?.[0]?.status;
      return !status ? "missing" : status === "processed" ? "done" : status === "failed" ? "failed" : status === "needs-attention" ? "attention" : "pending";
    },
    readWebhook(body, headers) {
      if (!isFromPaystack(body, headers, options.secretKey, options.signingSecret)) return null;
      const { event, data } = JSON.parse(body.toString("utf8")) as { event?: string; data?: Charge & { transaction_reference?: string; refund_reference?: string | null } };
      if (event === "charge.success" && data?.reference && data.currency === "NGN") return { type: "paid", reference: data.reference, amount: Math.floor((data.amount ?? 0) / KOBO) };
      if (event?.startsWith("refund.") && data?.transaction_reference) {
        return { type: "refund", reference: data.transaction_reference, amount: toNaira(data.amount), done: event === "refund.processed", id: data.refund_reference ?? "" };
      }
      return { type: "other" };
    },
  };
}
