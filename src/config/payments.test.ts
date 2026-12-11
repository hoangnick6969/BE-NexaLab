import { describe, expect, it } from "vitest";
import { listedProviders, parsePaymentConfig, parsePaymentPacks, simulateAllowed } from "./payments";

const dev = { APP_ENV: "test", PAYMENT_MODE: "fake" };

describe("payment config", () => {
  it("refuses the fake gateway outside development and test", () => {
    expect(() => parsePaymentConfig({ APP_ENV: "production", PAYMENT_MODE: "fake" })).toThrow(/development or test/);
    expect(() => parsePaymentConfig({ APP_ENV: "pilot", PAYMENT_MODE: "fake" })).toThrow(/development or test/);
    expect(() => parsePaymentConfig({ PAYMENT_MODE: "fake" })).toThrow(/development or test/);
    expect(parsePaymentConfig({}).mode).toBe("sandbox");
    expect(listedProviders(parsePaymentConfig({ APP_ENV: "production" }))).toEqual([]);
    expect(parsePaymentConfig({ APP_ENV: "test" }).mode).toBe("fake");
    expect(parsePaymentConfig(dev).mode).toBe("fake");
    expect(parsePaymentConfig(dev).momo).toBeNull();
  });

  it("hides a sandbox provider whose keys are missing and keeps one whose keys are set", () => {
    const config = parsePaymentConfig({ APP_ENV: "production", PAYMENT_MODE: "sandbox", MOMO_PARTNER_CODE: "MOMO", MOMO_ACCESS_KEY: "ak", MOMO_SECRET_KEY: "sk" });
    expect(config.momo?.partnerCode).toBe("MOMO");
    expect(config.paypal).toBeNull();
  });

  it("rejects a pack outside the credit and price ceilings or with a repeated id", () => {
    expect(() => parsePaymentPacks(JSON.stringify([{ id: "pack-50", credits: 100_001, priceVnd: 1 }]))).toThrow(/credits/);
    expect(() => parsePaymentPacks(JSON.stringify([{ id: "pack-50", credits: 1, priceVnd: 100_000_001 }]))).toThrow(/priceVnd/);
    expect(() => parsePaymentPacks(JSON.stringify([{ id: "pack-50", credits: 1, priceVnd: 1 }, { id: "pack-50", credits: 2, priceVnd: 2 }]))).toThrow(/unique/);
  });

  it("allows the simulate route only for a non-production dev or test fake mode", () => {
    expect(simulateAllowed({ APP_ENV: "development", NODE_ENV: "development" }, "fake")).toBe(true);
    expect(simulateAllowed({ APP_ENV: "test", NODE_ENV: "test" }, "fake")).toBe(true);
    expect(simulateAllowed({ APP_ENV: "production", NODE_ENV: "production" }, "fake")).toBe(false);
    expect(simulateAllowed({ APP_ENV: "development", NODE_ENV: "production" }, "fake")).toBe(false);
    expect(simulateAllowed({ APP_ENV: "test", NODE_ENV: "test" }, "sandbox")).toBe(false);
  });
});
