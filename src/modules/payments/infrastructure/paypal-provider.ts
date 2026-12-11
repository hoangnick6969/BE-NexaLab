import type { PayPalConfig } from "../../../config/payments";
import { parseDecimalToMinor } from "../application/payment-money";
import { PaymentCaptureError, type CreatePaymentInput, type CreatePaymentResult, type HeaderMap, type NormalizedPayment, type PaymentProviderAdapter } from "../application/payment-provider";

type FetchImpl = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

const HEADER_NAMES = ["paypal-auth-algo", "paypal-cert-url", "paypal-transmission-id", "paypal-transmission-sig", "paypal-transmission-time"] as const;

function header(headers: HeaderMap, name: string) {
  const value = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function captureOf(order: any): NormalizedPayment | null {
  const captures = order?.purchase_units?.[0]?.payments?.captures;
  const completed = Array.isArray(captures) ? captures.find((row: any) => row?.status === "COMPLETED" && row?.id) : null;
  if (!completed || !order?.id) return null;
  const cents = parseDecimalToMinor(String(completed.amount?.value ?? ""));
  return {
    providerEventId: `paypal-capture:${completed.id}`,
    providerOrderId: String(order.id),
    providerTxnId: String(completed.id),
    status: "PAID",
    currency: String(completed.amount?.currency_code ?? ""),
    amountMinor: cents ?? -1,
  };
}

/**
 * PayPal Orders v2. Amounts travel as a 2-decimal string built from integer cents.
 * Capture and the CAPTURE.COMPLETED webhook share `paypal-capture:<captureId>`, so the second arrival is a duplicate.
 * A timeout, 5xx, or ORDER_ALREADY_CAPTURED reads the order back and settles the completed capture instead of dropping it.
 */
export class PayPalPaymentProvider implements PaymentProviderAdapter {
  readonly name = "PAYPAL" as const;
  private token: { value: string; until: number } | null = null;

  constructor(private config: PayPalConfig, private fetchImpl: FetchImpl = fetch as unknown as FetchImpl) {}

  private async request(path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
    const response = await this.fetchImpl(`${this.config.apiBase}${path}`, { ...init, signal: AbortSignal.timeout(15_000) });
    const text = await response.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { ok: response.ok, status: response.status, text, json, raw: Buffer.from(text) };
  }

  private async accessToken() {
    if (this.token && this.token.until > Date.now()) return this.token.value;
    const basic = Buffer.from(`${this.config.clientId}:${this.config.clientSecret}`).toString("base64");
    const response = await this.request("/v1/oauth2/token", {
      method: "POST",
      headers: { authorization: `Basic ${basic}`, "content-type": "application/x-www-form-urlencoded" },
      body: "grant_type=client_credentials",
    });
    if (!response.ok || typeof response.json?.access_token !== "string") throw new PaymentCaptureError("PAYMENT_PROVIDER_ERROR");
    const expires = Number(response.json.expires_in);
    this.token = { value: response.json.access_token, until: Date.now() + Math.max(0, (Number.isFinite(expires) ? expires : 60) - 60) * 1000 };
    return this.token.value;
  }

  async createPayment(order: CreatePaymentInput): Promise<CreatePaymentResult> {
    const token = await this.accessToken();
    const response = await this.request("/v2/checkout/orders", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        intent: "CAPTURE",
        purchase_units: [{ custom_id: order.id, amount: { currency_code: "USD", value: order.usdValue } }],
        payment_source: { paypal: { experience_context: { return_url: order.paypalReturnUrl, cancel_url: order.redirectUrl, user_action: "PAY_NOW" } } },
      }),
    });
    const link = Array.isArray(response.json?.links) ? response.json.links.find((item: any) => item?.rel === "payer-action" || item?.rel === "approve") : null;
    if (!response.ok || typeof response.json?.id !== "string" || typeof link?.href !== "string") throw new Error("PAYPAL_CREATE_FAILED");
    return { providerOrderId: response.json.id, payUrl: link.href, qrContent: link.href };
  }

  private async readCompleted(providerOrderId: string) {
    const token = await this.accessToken();
    const response = await this.request(`/v2/checkout/orders/${encodeURIComponent(providerOrderId)}`, { headers: { authorization: `Bearer ${token}` } });
    const payment = response.ok ? captureOf(response.json) : null;
    if (!payment) throw new PaymentCaptureError("PAYMENT_PROVIDER_ERROR");
    return { payment, raw: response.raw };
  }

  async capture(order: { providerOrderId: string }) {
    const token = await this.accessToken();
    let response;
    try {
      response = await this.request(`/v2/checkout/orders/${encodeURIComponent(order.providerOrderId)}/capture`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      });
    } catch (error) {
      if (error instanceof PaymentCaptureError) throw error;
      return this.readCompleted(order.providerOrderId);
    }
    const issue = Array.isArray(response.json?.details) ? response.json.details.some((detail: any) => detail?.issue === "ORDER_ALREADY_CAPTURED") : false;
    if (response.status >= 500 || response.json?.name === "ORDER_ALREADY_CAPTURED" || issue) return this.readCompleted(order.providerOrderId);
    if (response.json?.name === "ORDER_NOT_APPROVED" || (Array.isArray(response.json?.details) && response.json.details.some((detail: any) => detail?.issue === "ORDER_NOT_APPROVED")))
      throw new PaymentCaptureError("PAYMENT_NOT_APPROVED");
    const payment = response.ok ? captureOf(response.json) : null;
    if (!payment) throw new PaymentCaptureError("PAYMENT_PROVIDER_ERROR");
    return { payment, raw: response.raw };
  }

  async parseNotification(rawBody: Buffer, headers: HeaderMap): Promise<NormalizedPayment | null> {
    const values = HEADER_NAMES.map((name) => header(headers, name));
    if (values.some((value) => !value)) return null;
    const cert = values[1] ?? "";
    if (!cert.startsWith("https://")) return null;
    let event: any;
    try {
      event = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return null;
    }
    const token = await this.accessToken();
    const verified = await this.request("/v1/notifications/verify-webhook-signature", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        auth_algo: values[0],
        cert_url: values[1],
        transmission_id: values[2],
        transmission_sig: values[3],
        transmission_time: values[4],
        webhook_id: this.config.webhookId,
        webhook_event: event,
      }),
    });
    if (verified.json?.verification_status !== "SUCCESS") return null;
    const resource = event?.resource ?? {};
    const orderId = String(resource?.supplementary_data?.related_ids?.order_id ?? "");
    const captureId = String(resource?.id ?? "");
    if (event?.event_type === "PAYMENT.CAPTURE.COMPLETED" || event?.event_type === "PAYMENT.CAPTURE.DENIED") {
      const cents = parseDecimalToMinor(String(resource?.amount?.value ?? ""));
      return {
        providerEventId: `${event.event_type === "PAYMENT.CAPTURE.DENIED" ? "paypal-denied" : "paypal-capture"}:${captureId}`,
        providerOrderId: orderId,
        providerTxnId: captureId || null,
        status: event.event_type === "PAYMENT.CAPTURE.DENIED" ? "FAILED" : "PAID",
        currency: String(resource?.amount?.currency_code ?? ""),
        amountMinor: cents ?? -1,
      };
    }
    return {
      providerEventId: String(event?.id ?? `paypal-event:${verified.raw.toString("hex").slice(0, 32)}`),
      providerOrderId: "",
      providerTxnId: null,
      status: "FAILED",
      currency: "USD",
      amountMinor: 0,
      disposition: "IGNORE",
    };
  }
}
