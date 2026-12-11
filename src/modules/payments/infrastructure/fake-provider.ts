import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { PaymentConfig } from "../../../config/payments";
import type { CreatePaymentInput, CreatePaymentResult, HeaderMap, NormalizedPayment, PaymentProviderAdapter } from "../application/payment-provider";

function sign(secret: string, fields: string[]) {
  return createHmac("sha256", secret).update(fields.join("|")).digest("hex");
}

function same(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Dev/test gateway. The HMAC secret is random per process and never leaves it: the simulate route signs,
 * and this parser checks, so a test cannot forge a paid notification without going through the route.
 */
export class FakePaymentProvider implements PaymentProviderAdapter {
  readonly name = "FAKE" as const;
  private readonly secret = randomBytes(32).toString("hex");

  constructor(private config: Pick<PaymentConfig, "webBaseUrl">) {}

  async createPayment(order: CreatePaymentInput): Promise<CreatePaymentResult> {
    const payUrl = `${this.config.webBaseUrl.replace(/\/$/, "")}/dev/pay/${order.id}`;
    return { providerOrderId: `fake-${order.id}`, payUrl, qrContent: payUrl };
  }

  buildSimulation(order: { id: string; providerOrderId: string | null; amountMinor: number }, outcome: "PAID" | "FAILED" | "MISMATCH" | "DUPLICATE"): Buffer {
    const kind = outcome === "DUPLICATE" ? "PAID" : outcome;
    const body = {
      providerOrderId: order.providerOrderId ?? `fake-${order.id}`,
      providerEventId: `fake:${order.id}:${kind === "MISMATCH" ? "MISMATCH" : kind}`,
      providerTxnId: `fake-txn-${order.id}`,
      status: kind === "FAILED" ? "FAILED" : "PAID",
      currency: "VND",
      amountMinor: kind === "MISMATCH" ? order.amountMinor + 1 : order.amountMinor,
    };
    const signature = sign(this.secret, [body.providerOrderId, body.providerEventId, body.providerTxnId, body.status, body.currency, String(body.amountMinor)]);
    return Buffer.from(JSON.stringify({ ...body, signature }));
  }

  async parseNotification(rawBody: Buffer, _headers: HeaderMap): Promise<NormalizedPayment | null> {
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return null;
    }
    const providerOrderId = String(body.providerOrderId ?? "");
    const providerEventId = String(body.providerEventId ?? "");
    const providerTxnId = body.providerTxnId == null ? "" : String(body.providerTxnId);
    const status = body.status === "FAILED" ? "FAILED" : body.status === "PAID" ? "PAID" : "";
    const currency = String(body.currency ?? "");
    const amountMinor = body.amountMinor;
    if (!providerOrderId || !providerEventId || !status || !Number.isInteger(amountMinor)) return null;
    const expected = sign(this.secret, [providerOrderId, providerEventId, providerTxnId, status, currency, String(amountMinor)]);
    if (typeof body.signature !== "string" || !same(body.signature, expected)) return null;
    return { providerEventId, providerOrderId, providerTxnId: providerTxnId || null, status, currency, amountMinor: amountMinor as number };
  }
}
