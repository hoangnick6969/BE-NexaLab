export type PaymentProviderName = "MOMO" | "PAYPAL" | "FAKE";

export type CreatePaymentInput = {
  id: string;
  credits: number;
  priceVnd: number;
  amountMinor: number;
  currency: "VND" | "USD";
  usdValue: string | null;
  ipnUrl: string;
  redirectUrl: string;
  paypalReturnUrl: string;
};

export type CreatePaymentResult = { providerOrderId: string; payUrl: string; qrContent: string };

/**
 * A verified notification. `currency` is whatever the provider sent (EUR fails the order's exact match).
 * IGNORE records the event and does not move the order (PayPal event types other than capture completed/denied,
 * and MoMo resultCode 9000).
 */
export type NormalizedPayment = {
  providerEventId: string;
  providerOrderId: string;
  providerTxnId: string | null;
  status: "PAID" | "FAILED";
  currency: string;
  amountMinor: number;
  disposition?: "SETTLE" | "IGNORE";
};

export type HeaderMap = Record<string, string | string[] | undefined>;

export class PaymentCaptureError extends Error {
  constructor(readonly code: "PAYMENT_NOT_APPROVED" | "PAYMENT_PROVIDER_ERROR") {
    super(code);
    this.name = "PaymentCaptureError";
  }
}

export interface PaymentProviderAdapter {
  name: PaymentProviderName;
  createPayment(order: CreatePaymentInput): Promise<CreatePaymentResult>;
  /** Null when the signature is missing or wrong. The caller records that as REJECTED_SIGNATURE, not as this event id. */
  parseNotification(rawBody: Buffer, headers: HeaderMap): Promise<NormalizedPayment | null>;
  capture?(order: { providerOrderId: string }): Promise<{ payment: NormalizedPayment; raw: Buffer }>;
  /** Dev/test fake gateway only. Signs a notification the same parser accepts. */
  buildSimulation?(order: { id: string; providerOrderId: string | null; amountMinor: number }, outcome: "PAID" | "FAILED" | "MISMATCH" | "DUPLICATE"): Buffer;
}

export const PAYMENT_PROVIDERS = Symbol("PAYMENT_PROVIDERS");
export const PAYMENT_QR = Symbol("PAYMENT_QR");
