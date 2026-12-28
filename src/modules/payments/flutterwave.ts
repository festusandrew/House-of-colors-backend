import { createHash, timingSafeEqual } from "node:crypto";
import { AppError } from "../../lib/errors.ts";
import type { PaymentProvider, ProviderRefund, Receipt } from "./provider.ts";

/** Flutterwave's v3 API, with its hosted Checkout page. See https://developer.flutterwave.com/docs */

type Transaction = { id: number; tx_ref: string; flw_ref: string; amount: number; currency: string; status: string };
type Refund = { id: number; amount_refunded: number; status: string; flw_ref: string; comment?: string | null; comments?: string | null; meta?: string | { disburse_status?: string } | null; created_at: string };

/** Flutterwave allows a payment page to stay open for a day at most. */
export const MAX_PAGE_MINUTES = 1440;
/** Card refunds take up to 15 days, says Flutterwave. After that, someone should look. */
const REFUND_DAYS = 15;

const sameText = (a: string, b: string) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

/**
 * Flutterwave puts the secret hash from its dashboard in a header, unchanged. It
 * does not cover the message, so it proves who sent a webhook but not what it says.
 */
export const isFromFlutterwave = (headers: Record<string, string | string[] | undefined>, secretHash: string | undefined) => {
  const given = headers["verif-hash"];
  return Boolean(secretHash) && typeof given === "string" && sameText(given, secretHash!);
};

function disbursement(meta: Refund["meta"]) {
  try { return (typeof meta === "string" ? JSON.parse(meta) as { disburse_status?: string } : meta)?.disburse_status; } catch { return undefined; }
}

/** Plain "completed" only means Flutterwave has started. "completed-mpgs" and the like mean the customer has the money. */
export function refundState(refund: Pick<Refund, "status" | "meta" | "created_at">, now = Date.now()): ProviderRefund["state"] {
  const status = refund.status.toLowerCase();
  if (status.includes("fail")) return "failed";
  if (status === "successful" || /^completed.+/.test(status)) return "done";
  const late = now - Date.parse(refund.created_at) > REFUND_DAYS * 86_400_000;
  return late || disbursement(refund.meta) === "failed" ? "attention" : "pending";
}

export function createFlutterwave(options: { secretKey: string; secretHash?: string | undefined; baseUrl?: string }): PaymentProvider {
  const baseUrl = options.baseUrl ?? "https://api.flutterwave.com/v3";

  /** `expected` statuses, and refusals whose message matches `none`, are an answer (null) and not a fault. */
  async function call<T>(method: "GET" | "POST", path: string, { body, expected = [], none, seconds = 15 }: { body?: unknown; expected?: number[]; none?: RegExp; seconds?: number } = {}): Promise<T | null> {
    let response: Response;
    try {
      response = await fetch(baseUrl + path, {
        method,
        headers: { Authorization: `Bearer ${options.secretKey}`, "Content-Type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(seconds * 1000),
      });
    } catch (cause) {
      throw Object.assign(new AppError(502, "payment_unavailable", "We couldn’t reach the payment service. Please try again."), { cause });
    }
    if (expected.includes(response.status)) return null;
    const payload = (await response.json().catch(() => ({}))) as { status?: string; message?: string; data?: T };
    if (response.status === 400 && none?.test(payload.message ?? "")) return null;
    if (!response.ok || payload.status !== "success" || !payload.data) {
      throw Object.assign(new AppError(502, "payment_unavailable", "The payment service couldn’t do that. Please try again."), { cause: new Error(`Flutterwave ${response.status}: ${payload.message ?? "no message"}`) });
    }
    return payload.data;
  }

  const refunds = async (providerReference: string): Promise<ProviderRefund[]> => {
    const found = await call<Refund[]>("GET", `/refunds?flw_ref=${encodeURIComponent(providerReference)}`, { expected: [404], none: /^no\b.*\bfound|not found/i });
    return (found ?? []).filter((r) => r.flw_ref === providerReference)
      .map((r) => ({ id: String(r.id), amount: Math.floor(Number(r.amount_refunded)), reference: r.comment ?? r.comments ?? null, state: refundState(r) }));
  };

  return {
    async start({ reference, amount, email, name, method, returnUrl, orderNumber, minutes }) {
      const data = await call<{ link: string }>("POST", "/payments", { body: {
        tx_ref: reference, amount, currency: "NGN", redirect_url: returnUrl,
        payment_options: method === "card" ? "card" : "banktransfer",
        customer: { email, name },
        customizations: { title: "House of Colors", description: `Order ${orderNumber}` },
        // The page closes when the order would be cancelled, so nobody pays for pieces that are back on sale.
        configurations: { session_duration: minutes },
        meta: { order_number: orderNumber },
      } });
      return { url: data!.link };
    },
    async check(reference, transactionId) {
      const receipt = (t: Transaction | null | undefined): Receipt | null => t?.status === "successful" && t.tx_ref === reference && t.currency === "NGN"
        ? { amount: Math.floor(Number(t.amount)), providerId: String(t.id), providerReference: t.flw_ref } : null;
      if (transactionId) return receipt(await call<Transaction>("GET", `/transactions/${encodeURIComponent(transactionId)}/verify`, { expected: [400, 404] }));
      const latest = await call<Transaction>("GET", `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`, { expected: [400, 404] });
      // Null means Flutterwave has never heard of it, so nothing was paid.
      if (!latest || latest.status === "successful") return receipt(latest);
      // Someone can fail and then succeed on the same page, and this may have been the failed try.
      const paid = await call<Transaction[]>("GET", `/transactions?tx_ref=${encodeURIComponent(reference)}&status=successful`, { expected: [400, 404] });
      return paid?.map(receipt).find(Boolean) ?? null;
    },
    async refund({ amount, providerId, providerReference, refundReference }) {
      // Flutterwave would send the money twice if asked twice, so look first.
      if ((await refunds(providerReference)).some((r) => r.state !== "failed" && r.amount >= amount)) return;
      // No amount means all of it. Its own time limit is 28 seconds, so wait longer than that for the answer.
      await call("POST", `/transactions/${encodeURIComponent(providerId)}/refund`, { body: { comments: refundReference }, seconds: 40 });
    },
    refunds: ({ providerReference }) => refunds(providerReference),
    readWebhook(body, headers) {
      if (!isFromFlutterwave(headers, options.secretHash)) return null;
      const message = JSON.parse(body.toString("utf8")) as { event?: string; data?: Partial<Transaction>; id?: number; FlwRef?: string; AmountRefunded?: number };
      if (message.event === "charge.completed" && message.data?.status === "successful" && message.data.id && message.data.tx_ref) {
        return { type: "payment", reference: message.data.tx_ref, transactionId: String(message.data.id) };
      }
      // Refunds have no event name.
      if (message.AmountRefunded !== undefined && message.id && message.FlwRef) return { type: "refund", id: String(message.id), providerReference: message.FlwRef };
      return { type: "other" };
    },
  };
}
