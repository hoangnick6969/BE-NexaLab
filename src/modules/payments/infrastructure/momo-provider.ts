import type { MomoConfig } from "../../../config/payments";
import { momoCreateRaw, momoSign, verifyMomoIpn } from "../application/momo-signature";
import type { CreatePaymentInput, CreatePaymentResult, HeaderMap, NormalizedPayment, PaymentProviderAdapter } from "../application/payment-provider";

type FetchImpl = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json: () => Promise<any> }>;

/** MoMo captureWallet. The create call and the IPN share the documented HMAC field lists. */
export class MomoPaymentProvider implements PaymentProviderAdapter {
  readonly name = "MOMO" as const;

  constructor(private config: MomoConfig, private fetchImpl: FetchImpl = fetch as unknown as FetchImpl) {}

  async createPayment(order: CreatePaymentInput): Promise<CreatePaymentResult> {
    const fields = {
      accessKey: this.config.accessKey,
      amount: String(order.priceVnd),
      extraData: "",
      ipnUrl: order.ipnUrl,
      orderId: order.id,
      orderInfo: `NexaLab nạp ${order.credits} tín dụng`,
      partnerCode: this.config.partnerCode,
      redirectUrl: order.redirectUrl,
      requestId: order.id,
      requestType: "captureWallet",
    };
    const response = await this.fetchImpl(this.config.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...fields, signature: momoSign(momoCreateRaw(fields), this.config.secretKey), lang: "vi" }),
      signal: AbortSignal.timeout(15_000),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || payload?.resultCode !== 0 || typeof payload?.payUrl !== "string") throw new Error("MOMO_CREATE_FAILED");
    const payUrl = payload.payUrl as string;
    const qrContent = typeof payload.qrCodeUrl === "string" && payload.qrCodeUrl ? payload.qrCodeUrl : payUrl;
    return { providerOrderId: order.id, payUrl, qrContent };
  }

  async parseNotification(rawBody: Buffer, _headers: HeaderMap): Promise<NormalizedPayment | null> {
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return null;
    }
    const checked = verifyMomoIpn(body, this.config);
    if (!checked.ok) return null;
    const { ipn } = checked;
    const amount = Number(ipn.amount);
    if (!Number.isInteger(amount)) return null;
    const base = {
      providerEventId: `${ipn.orderId}:${ipn.transId}:${ipn.resultCode}`,
      providerOrderId: ipn.orderId,
      providerTxnId: ipn.transId || null,
      currency: "VND",
      amountMinor: amount,
    };
    if (ipn.resultCode === 9000) return { ...base, status: "FAILED", disposition: "IGNORE" };
    if (ipn.resultCode === 0) return { ...base, status: "PAID" };
    return { ...base, status: "FAILED" };
  }
}
