import { beforeEach, describe, expect, it } from "vitest";
import { parsePaymentConfig } from "../../../config/payments";
import { makeCreditsStore } from "../../ai/application/credits-test-kit";
import { reconcileCredits } from "../../ai/application/credits-reconcile";
import { MomoPaymentProvider } from "../infrastructure/momo-provider";
import { FakePaymentProvider } from "../infrastructure/fake-provider";
import { momoIpnRaw, momoSign, verifyMomoIpn } from "./momo-signature";
import { PaymentOrdersService } from "./payment-orders.service";
import { recordRejectedPayment, settlePayment } from "./payment-settlement";

const config = parsePaymentConfig({
  APP_ENV: "test",
  PAYMENT_MODE: "fake",
  PAYMENT_USD_RATE_VND: "25000",
  PAYMENT_WEB_BASE_URL: "http://web.test",
  PAYMENT_PUBLIC_BASE_URL: "http://api.test",
});
const env = { APP_ENV: "test", NODE_ENV: "test" };
const req = (sub = "t1", key = "idem-key-01") => ({ user: { sub }, headers: { "idempotency-key": key } });

describe("top-up orders and settlement", () => {
  let store: ReturnType<typeof makeCreditsStore>;
  let service: PaymentOrdersService;

  beforeEach(() => {
    store = makeCreditsStore();
    service = new PaymentOrdersService(store as any, config, true, new Map([["FAKE", new FakePaymentProvider(config)]]), async (text) => `data:image/png,${text}`, env);
  });

  const balance = () => store.creditAccount.rows.find((row) => row.kind === "TEACHER_AVAILABLE" && row.ownerId === "t1")?.balance ?? 0;

  it("grants a fake pack once, ignores a forged event id, and keeps a second notification from granting again", async () => {
    const created = await service.create(req(), { packId: "pack-50", provider: "FAKE" });
    expect(created.qrDataUrl).toContain("http://web.test/dev/pay/");
    expect(created.amountMinor).toBe(50_000);
    await recordRejectedPayment(store, "FAKE", Buffer.from(JSON.stringify({ providerEventId: "fake:" + created.id + ":PAID" })));
    const paid = await service.simulate(req(), created.id, { outcome: "PAID" });
    expect(paid.outcome).toBe("GRANTED");
    expect(paid.order.status).toBe("PAID");
    expect(balance()).toBe(50);
    const again = await service.simulate(req(), created.id, { outcome: "DUPLICATE" });
    expect(again.outcome).toBe("DUPLICATE");
    expect(balance()).toBe(50);
    expect(store.auditLog.rows.find((row) => row.action === "payments.order_paid")?.after).toMatchObject({ orderId: created.id, provider: "FAKE", credits: 50, priceVnd: 50_000, packId: "pack-50" });
    const report = reconcileCredits({
      accounts: store.creditAccount.rows.map((row) => ({ id: row.id, kind: row.kind, ownerId: row.ownerId ?? null, balance: row.balance })),
      transactions: store.creditTransaction.rows.map((row) => ({ id: row.id, kind: row.kind, aiJobId: row.aiJobId ?? null, actorId: row.actorId ?? null, systemKey: row.systemKey ?? null })),
      entries: store.creditEntry.rows.map((row) => ({ id: row.id, transactionId: row.transactionId, accountId: row.accountId, amount: row.amount })),
      jobs: [],
      pricingVersionIds: [],
      paymentOrders: store.paymentOrder.rows.map((row) => ({ id: row.id, status: row.status, credits: row.credits, creditTransactionId: row.creditTransactionId ?? null })),
    });
    expect(report.ok).toBe(true);
  });

  it("does not grant on a mismatch or a failure, and does grant a verified payment after cancel or expiry", async () => {
    const mismatch = await service.create(req("t1", "idem-key-02"), { packId: "pack-50", provider: "FAKE" });
    expect((await service.simulate(req(), mismatch.id, { outcome: "MISMATCH" })).order.status).toBe("AMOUNT_MISMATCH");
    expect(balance()).toBe(0);
    const failed = await service.create(req("t1", "idem-key-03"), { packId: "pack-50", provider: "FAKE" });
    expect((await service.simulate(req(), failed.id, { outcome: "FAILED" })).order.status).toBe("FAILED");
    const cancelled = await service.create(req("t1", "idem-key-04"), { packId: "pack-50", provider: "FAKE" });
    await service.cancel(req(), cancelled.id);
    expect((await service.simulate(req(), cancelled.id, { outcome: "PAID" })).outcome).toBe("GRANTED");
    expect(balance()).toBe(50);
    const expiring = await service.create(req("t1", "idem-key-05"), { packId: "pack-50", provider: "FAKE" });
    await store.paymentOrder.update({ where: { id: expiring.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await service.expire();
    expect((await service.get(req(), expiring.id)).status).toBe("EXPIRED");
    expect((await service.simulate(req(), expiring.id, { outcome: "PAID" })).outcome).toBe("GRANTED");
    expect(balance()).toBe(100);
  });

  it("lets only five pending orders through, refuses another teacher's order, and refuses an expired capture", async () => {
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, index) => service.create(req("t1", `idem-key-${index}0`), { packId: "pack-50", provider: "FAKE" })));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(5);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: { response: { code: "PAYMENT_TOO_MANY_PENDING" } } });
    const created = (results.find((result) => result.status === "fulfilled") as PromiseFulfilledResult<any>).value;
    await expect(service.get(req("t2"), created.id)).rejects.toMatchObject({ response: { code: "PAYMENT_ORDER_NOT_FOUND" } });
    await store.paymentOrder.update({ where: { id: created.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await expect(service.capture(req(), created.id)).rejects.toMatchObject({ response: { code: "PAYMENT_QUOTE_EXPIRED" } });
  });

  it("returns 404 for simulate outside dev/fake and 409 when credits are off", async () => {
    const hidden = new PaymentOrdersService(store as any, config, true, new Map([["FAKE", new FakePaymentProvider(config)]]), async (text) => text, { APP_ENV: "production", NODE_ENV: "production" });
    await expect(hidden.simulate(req(), "missing", { outcome: "PAID" })).rejects.toMatchObject({ status: 404 });
    const off = new PaymentOrdersService(store as any, config, false, new Map(), async (text) => text, env);
    await expect(off.create(req(), { packId: "pack-50", provider: "FAKE" })).rejects.toMatchObject({ response: { code: "AI_CREDITS_DISABLED" } });
    expect(off.packs().enabled).toBe(false);
  });

  it("grants one credit when a capture and a webhook share an event id, and rejects a wrong USD amount", async () => {
    await store.paymentOrder.create({
      data: {
        id: "usd-1", teacherId: "t1", packId: "pack-150", credits: 150, priceVnd: 135_000, provider: "PAYPAL", status: "PENDING",
        currency: "USD", amountMinor: 540, providerOrderId: "ORDER1", idempotencyKey: "idem-usd-1", expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const payment = { providerEventId: "paypal-capture:CAP1", providerOrderId: "ORDER1", providerTxnId: "CAP1", status: "PAID" as const, currency: "USD", amountMinor: 540 };
    const [first, second] = await Promise.all([
      settlePayment(store, { provider: "PAYPAL", payloadSha256: "a", verified: true, payment }),
      settlePayment(store, { provider: "PAYPAL", payloadSha256: "a", verified: true, payment }),
    ]);
    expect([first.outcome, second.outcome].sort()).toEqual(["DUPLICATE", "GRANTED"]);
    expect(store.creditAccount.rows.find((row) => row.ownerId === "t1")?.balance).toBe(150);
    await store.paymentOrder.create({
      data: {
        id: "usd-2", teacherId: "t1", packId: "pack-150", credits: 150, priceVnd: 135_000, provider: "PAYPAL", status: "PENDING",
        currency: "USD", amountMinor: 540, providerOrderId: "ORDER2", idempotencyKey: "idem-usd-2", expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const short = await settlePayment(store, { provider: "PAYPAL", payloadSha256: "b", verified: true, payment: { ...payment, providerEventId: "paypal-capture:CAP2", providerOrderId: "ORDER2", amountMinor: 539 } });
    const euro = await settlePayment(store, { provider: "PAYPAL", payloadSha256: "c", verified: true, payment: { ...payment, providerEventId: "paypal-capture:CAP3", providerOrderId: "ORDER2", currency: "EUR", amountMinor: 540 } });
    expect(short.outcome).toBe("MISMATCH");
    expect(euro.outcome).toBe("MISMATCH");
    expect(store.creditAccount.rows.find((row) => row.ownerId === "t1")?.balance).toBe(150);
  });
});

describe("MoMo notification classification", () => {
  const keys = { partnerCode: "MOMO", accessKey: "F8BBA842ECF85", secretKey: "K951B6PE1waDMi640xX08PD3vg6EkVlz", endpoint: "https://example.test" };
  const provider = new MomoPaymentProvider(keys, async () => { throw new Error("no network"); });

  function body(resultCode: number) {
    const fields = {
      partnerCode: "MOMO", orderId: "ord", requestId: "ord", amount: "50000", orderInfo: "pay", orderType: "momo_wallet",
      transId: "99", resultCode: String(resultCode), message: "ok", payType: "qr", responseTime: "1458755549472", extraData: "",
    };
    const signature = momoSign(momoIpnRaw({ accessKey: keys.accessKey, ...fields }), keys.secretKey);
    return Buffer.from(JSON.stringify({ ...fields, signature }));
  }

  it("pays on result 0, ignores 9000, and fails any other code", async () => {
    expect(verifyMomoIpn(JSON.parse(body(0).toString()), keys).ok).toBe(true);
    expect(await provider.parseNotification(body(0), {})).toMatchObject({ status: "PAID", providerEventId: "ord:99:0" });
    expect(await provider.parseNotification(body(9000), {})).toMatchObject({ disposition: "IGNORE" });
    expect(await provider.parseNotification(body(1001), {})).toMatchObject({ status: "FAILED" });
    expect(await provider.parseNotification(Buffer.from("{"), {})).toBeNull();
  });
});
