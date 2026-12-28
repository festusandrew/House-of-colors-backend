/** What orders need from a payment company. Write another one of these to switch or add providers. */
export type PaymentProvider = {
  start(payment: { reference: string; amount: number; email: string; name: string; method: "card" | "transfer"; returnUrl: string; orderNumber: string; minutes: number }): Promise<{ url: string }>;
  /**
   * Asks the provider for the money received under one of our references, or null if there is none.
   * Never trust the shopper's browser or a webhook for this. A transaction id finds one exact attempt.
   */
  check(reference: string, transactionId?: string): Promise<Receipt | null>;
  /** Sends a whole payment back. Must be safe to call again when an earlier answer was lost. */
  refund(payment: Receipt & { refundReference: string }): Promise<void>;
  /** Every refund of a payment, including any made on the provider's own website. */
  refunds(payment: Pick<Receipt, "providerReference">): Promise<ProviderRefund[]>;
  /** The event in a webhook, or null when it is not from the provider. */
  readWebhook(body: Buffer, headers: Record<string, string | string[] | undefined>): PaymentEvent | null;
};

/** The provider's own names for a payment are needed later to refund it. */
export type Receipt = { amount: number; providerId: string; providerReference: string };
/** "attention" means someone has to look at it on the provider's website. */
export type ProviderRefund = { id: string; amount: number; reference: string | null; state: "pending" | "done" | "failed" | "attention" };
/** Webhooks only say where to look. What happened is always asked. */
export type PaymentEvent =
  | { type: "payment"; reference: string; transactionId: string }
  | { type: "refund"; id: string; providerReference: string }
  | { type: "other" };
