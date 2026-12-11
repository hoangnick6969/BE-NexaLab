import { describe, expect, it } from "vitest";
import { momoCreateRaw, momoSign, verifyMomoIpn } from "./momo-signature";
import { escapeCsvCell, formatUsdFromCents, parseDecimalToMinor, paymentsCsv, vndToUsdCents } from "./payment-money";
import { summarizeRevenue, vnMonthOf, vnMonthRange } from "./payment-month";
import { reconcileCredits } from "../../ai/application/credits-reconcile";

const KEYS = { accessKey: "F8BBA842ECF85", secretKey: "K951B6PE1waDMi640xX08PD3vg6EkVlz", partnerCode: "MOMO" };

describe("MoMo signatures", () => {
  it("builds the captureWallet raw string in the documented field order", () => {
    expect(momoCreateRaw({
      accessKey: "ak", amount: "50000", extraData: "", ipnUrl: "https://api.example/api/payments/momo/ipn",
      orderId: "ord", orderInfo: "NexaLab nạp 50 tín dụng", partnerCode: "MOMO", redirectUrl: "https://web.example/credits?order=ord",
      requestId: "ord", requestType: "captureWallet",
    })).toBe("accessKey=ak&amount=50000&extraData=&ipnUrl=https://api.example/api/payments/momo/ipn&orderId=ord&orderInfo=NexaLab nạp 50 tín dụng&partnerCode=MOMO&redirectUrl=https://web.example/credits?order=ord&requestId=ord&requestType=captureWallet");
  });

  it("accepts the documented IPN sample and rejects a wrong signature or partner", () => {
    const body = {
      partnerCode: "MOMO", orderId: "MOMO123456", requestId: "MOMO123456", amount: 50000, orderInfo: "pay with MoMo",
      orderType: "momo_wallet", transId: 234567890, resultCode: 0, message: "Successful.", payType: "qr",
      responseTime: 1458755549472, extraData: "", signature: "0da5aa7046ae01456705344f7fa12c60f5d5008a8edc2eca37d409e7c303346c",
    };
    expect(verifyMomoIpn(body, KEYS)).toMatchObject({ ok: true, ipn: { resultCode: 0, amount: "50000", transId: "234567890" } });
    expect(verifyMomoIpn({ ...body, signature: momoSign("tampered", KEYS.secretKey) }, KEYS).ok).toBe(false);
    expect(verifyMomoIpn({ ...body, partnerCode: "OTHER" }, KEYS).ok).toBe(false);
  });
});

describe("money, months and CSV", () => {
  it("converts pack 150 at 25_000 VND per USD to 540 cents and back without floats", () => {
    expect(vndToUsdCents(135_000, 25_000)).toBe(540);
    expect(formatUsdFromCents(540)).toBe("5.40");
    expect(parseDecimalToMinor("5.40")).toBe(540);
    expect(parseDecimalToMinor("5.4")).toBeNull();
    expect(parseDecimalToMinor("5.400")).toBeNull();
  });

  it("puts 23:30 Vietnam on the last day of November in November, and 00:30 the next day in December", () => {
    expect(vnMonthOf(new Date("2026-11-30T16:30:00Z"))).toEqual({ year: 2026, month: 11 });
    expect(vnMonthOf(new Date("2026-11-30T17:30:00Z"))).toEqual({ year: 2026, month: 12 });
    const november = vnMonthRange("2026-11");
    expect(new Date("2026-11-30T16:30:00Z").getTime()).toBeGreaterThanOrEqual(november.start.getTime());
    expect(new Date("2026-11-30T16:30:00Z").getTime()).toBeLessThan(november.end.getTime());
    expect(new Date("2026-11-30T17:30:00Z").getTime()).toBeGreaterThanOrEqual(november.end.getTime());
  });

  it("sums paid VND only, compares January with the previous December, and leaves changePct null when that month earned nothing", () => {
    const orders = [
      { status: "PAID", priceVnd: 50_000, credits: 50, currency: "VND", amountMinor: 50_000, paidAt: new Date("2026-11-30T16:30:00Z"), createdAt: new Date("2026-11-30T16:00:00Z") },
      { status: "PAID", priceVnd: 40_000, credits: 50, currency: "USD", amountMinor: 160, paidAt: new Date("2026-11-30T17:30:00Z"), createdAt: new Date("2026-11-30T17:00:00Z") },
      { status: "AMOUNT_MISMATCH", priceVnd: 9_999, credits: 50, currency: "VND", amountMinor: 1, paidAt: null, createdAt: new Date("2026-06-01T00:00:00Z") },
    ];
    const report = summarizeRevenue({ year: 2026, orders, events: [{ outcome: "UNMATCHED", receivedAt: new Date("2026-06-02T00:00:00Z") }], now: new Date("2026-01-15T02:00:00Z") });
    expect(report.months[10]).toMatchObject({ revenueVnd: 50_000, paidOrders: 1, creditsSold: 50, usdCents: 0 });
    expect(report.months[11]).toMatchObject({ revenueVnd: 40_000, usdCents: 160 });
    expect(report.currentMonth).toEqual({ revenueVnd: 0, previousRevenueVnd: 0, changePct: null });
    expect(report.needsReviewCount).toBe(2);
    const december = summarizeRevenue({ year: 2026, orders, events: [], now: new Date("2026-12-11T02:00:00Z") });
    expect(december.currentMonth.changePct).toBe(-20);
  });

  it("prefixes spreadsheet formulas", () => {
    expect(escapeCsvCell("=1+1")).toBe("'=1+1");
    expect(escapeCsvCell("+cmd")).toBe("'+cmd");
    const csv = paymentsCsv([{
      id: "o1", createdAt: new Date("2026-11-30T16:30:00Z"), paidAt: null,
      teacher: { id: "t", fullName: "=1+1", email: "a@b.c" }, packId: "pack-50", credits: 50, priceVnd: 50_000,
      provider: "FAKE", currency: "VND", amountMinor: 50_000, status: "PENDING", providerTxnId: null, creditTransactionId: null,
    }]);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).toContain("'=1+1");
  });
});

describe("payment reconcile", () => {
  const base = {
    accounts: [
      { id: "avail", kind: "TEACHER_AVAILABLE", ownerId: "t", balance: 50 },
      { id: "issue", kind: "SYSTEM_ISSUANCE", ownerId: null, balance: -50 },
    ],
    entries: [
      { id: "e1", transactionId: "tx", accountId: "avail", amount: 50 },
      { id: "e2", transactionId: "tx", accountId: "issue", amount: -50 },
    ],
    jobs: [],
    pricingVersionIds: [],
  };

  it("accepts one paid order pointing at its grant and rejects a paid order with no grant", () => {
    const ok = reconcileCredits({
      ...base,
      transactions: [{ id: "tx", kind: "GRANT", aiJobId: null, actorId: null, systemKey: "payment:fake:ord" }],
      paymentOrders: [{ id: "ord", status: "PAID", credits: 50, creditTransactionId: "tx" }],
    });
    expect(ok.ok).toBe(true);
    const broken = reconcileCredits({ ...base, transactions: [], paymentOrders: [{ id: "ord", status: "PAID", credits: 50, creditTransactionId: null }] });
    expect(broken.violations.map((item) => item.code)).toContain("PAYMENT_POSTING_MISMATCH");
  });
});
