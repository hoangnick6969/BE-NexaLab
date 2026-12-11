import { describe, expect, it } from "vitest";
import { PaymentCaptureError } from "../application/payment-provider";
import { PayPalPaymentProvider } from "./paypal-provider";

const config = { clientId: "id", clientSecret: "secret", webhookId: "wh", apiBase: "https://api-m.sandbox.paypal.com" };
const token = { access_token: "tok", expires_in: 3600 };
const completed = {
  id: "ORDER1",
  status: "COMPLETED",
  purchase_units: [{ payments: { captures: [{ id: "CAP1", status: "COMPLETED", amount: { currency_code: "USD", value: "5.40" } }] } }],
};

function json(status: number, body: unknown) {
  const text = JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

function headers() {
  return {
    "paypal-auth-algo": "SHA256withRSA",
    "paypal-cert-url": "https://api.sandbox.paypal.com/cert.pem",
    "paypal-transmission-id": "tx",
    "paypal-transmission-sig": "sig",
    "paypal-transmission-time": "2026-12-11T00:00:00Z",
  };
}

describe("PayPal adapter", () => {
  it("recovers a completed capture when PayPal says the order was already captured", async () => {
    const calls: string[] = [];
    const fetchImpl = async (url: string, init?: { method?: string }) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/v1/oauth2/token")) return json(200, token);
      if (url.endsWith("/capture")) return json(422, { name: "UNPROCESSABLE_ENTITY", details: [{ issue: "ORDER_ALREADY_CAPTURED" }] });
      if (url.endsWith("/v2/checkout/orders/ORDER1")) return json(200, completed);
      throw new Error(url);
    };
    const provider = new PayPalPaymentProvider(config, fetchImpl);
    const result = await provider.capture({ providerOrderId: "ORDER1" });
    expect(result.payment).toMatchObject({ providerEventId: "paypal-capture:CAP1", providerOrderId: "ORDER1", providerTxnId: "CAP1", amountMinor: 540, currency: "USD", status: "PAID" });
    expect(calls.some((call) => call.startsWith("GET ") && call.endsWith("/v2/checkout/orders/ORDER1"))).toBe(true);
  });

  it("reads the order back after a capture timeout", async () => {
    const fetchImpl = async (url: string, init?: { method?: string }) => {
      if (url.endsWith("/v1/oauth2/token")) return json(200, token);
      if (init?.method === "POST" && url.endsWith("/capture")) throw new Error("timeout");
      if (url.endsWith("/v2/checkout/orders/ORDER1")) return json(200, completed);
      throw new Error(url);
    };
    const result = await new PayPalPaymentProvider(config, fetchImpl).capture({ providerOrderId: "ORDER1" });
    expect(result.payment.providerEventId).toBe("paypal-capture:CAP1");
  });

  it("refuses a buyer who has not approved", async () => {
    const fetchImpl = async (url: string) => {
      if (url.endsWith("/v1/oauth2/token")) return json(200, token);
      return json(422, { name: "UNPROCESSABLE_ENTITY", details: [{ issue: "ORDER_NOT_APPROVED" }] });
    };
    await expect(new PayPalPaymentProvider(config, fetchImpl).capture({ providerOrderId: "ORDER1" })).rejects.toBeInstanceOf(PaymentCaptureError);
  });

  it("maps a verified CAPTURE.COMPLETED webhook to the capture id and ignores other event types", async () => {
    const fetchImpl = async (url: string) => {
      if (url.endsWith("/v1/oauth2/token")) return json(200, token);
      if (url.endsWith("/verify-webhook-signature")) return json(200, { verification_status: "SUCCESS" });
      throw new Error(url);
    };
    const provider = new PayPalPaymentProvider(config, fetchImpl);
    const completedEvent = Buffer.from(JSON.stringify({
      id: "WH-1",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: { id: "CAP1", amount: { currency_code: "USD", value: "5.40" }, supplementary_data: { related_ids: { order_id: "ORDER1" } } },
    }));
    expect(await provider.parseNotification(completedEvent, headers())).toMatchObject({
      providerEventId: "paypal-capture:CAP1", providerOrderId: "ORDER1", providerTxnId: "CAP1", amountMinor: 540, currency: "USD",
    });
    const other = Buffer.from(JSON.stringify({ id: "WH-2", event_type: "CHECKOUT.ORDER.APPROVED", resource: {} }));
    expect(await provider.parseNotification(other, headers())).toMatchObject({ disposition: "IGNORE", providerEventId: "WH-2" });
    expect(await provider.parseNotification(completedEvent, { "paypal-auth-algo": "x" })).toBeNull();
    const denied = new PayPalPaymentProvider(config, async (url: string) => {
      if (url.endsWith("/v1/oauth2/token")) return json(200, token);
      return json(200, { verification_status: "FAILURE" });
    });
    expect(await denied.parseNotification(completedEvent, headers())).toBeNull();
  });
});
