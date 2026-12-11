/**
 * F3 teacher credit top-up configuration. Read only from the environment; this file imports no module code.
 * `fake` is the default so local UAT and tests never call MoMo or PayPal. It is refused outside development and test.
 */

export const PAYMENT_CONFIG = Symbol("PAYMENT_CONFIG");
export const PAYMENT_CREDITS_ENABLED = Symbol("PAYMENT_CREDITS_ENABLED");
export const PROCESS_ENV = Symbol("PROCESS_ENV");

/** Same ceiling as MAX_CREDITS_PER_OPERATION in the credits contract. Config must not import a module. */
const MAX_PACK_CREDITS = 100_000;
const MAX_PACK_PRICE_VND = 100_000_000;

export type PaymentPack = { id: string; credits: number; priceVnd: number };
export type PaymentMode = "fake" | "sandbox";
export type PaymentProviderName = "MOMO" | "PAYPAL" | "FAKE";

export type MomoConfig = { partnerCode: string; accessKey: string; secretKey: string; endpoint: string };
export type PayPalConfig = { clientId: string; clientSecret: string; webhookId: string; apiBase: string };

export type PaymentConfig = {
  mode: PaymentMode;
  packs: PaymentPack[];
  usdRateVnd: number;
  rateSource: "fixed-demo";
  orderTtlMin: number;
  publicBaseUrl: string;
  webBaseUrl: string;
  momo: MomoConfig | null;
  paypal: PayPalConfig | null;
};

const DEFAULT_PACKS: PaymentPack[] = [
  { id: "pack-50", credits: 50, priceVnd: 50_000 },
  { id: "pack-150", credits: 150, priceVnd: 135_000 },
  { id: "pack-500", credits: 500, priceVnd: 400_000 },
];

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number) {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer between ${min} and ${max}`);
  return value;
}

function trimmed(env: NodeJS.ProcessEnv, name: string) {
  return env[name]?.trim() || "";
}

function origin(value: string) {
  return value.split(",")[0]?.trim().replace(/\/$/, "") || "";
}

/** Validates pack ids, uniqueness and the credit/price ceilings. Errors name the variable only. */
export function parsePaymentPacks(raw: string | undefined): PaymentPack[] {
  const text = raw?.trim() || JSON.stringify(DEFAULT_PACKS);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("PAYMENT_PACKS must be a JSON array");
  }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 20) throw new Error("PAYMENT_PACKS must contain 1 to 20 packs");
  const ids = new Set<string>();
  return parsed.map((item) => {
    const row = item as { id?: unknown; credits?: unknown; priceVnd?: unknown };
    if (typeof row?.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(row.id)) throw new Error("PAYMENT_PACKS id is invalid");
    if (ids.has(row.id)) throw new Error("PAYMENT_PACKS ids must be unique");
    ids.add(row.id);
    if (!Number.isInteger(row.credits) || (row.credits as number) < 1 || (row.credits as number) > MAX_PACK_CREDITS)
      throw new Error("PAYMENT_PACKS credits must be an integer between 1 and 100000");
    if (!Number.isInteger(row.priceVnd) || (row.priceVnd as number) < 1 || (row.priceVnd as number) > MAX_PACK_PRICE_VND)
      throw new Error("PAYMENT_PACKS priceVnd must be an integer between 1 and 100000000");
    return { id: row.id, credits: row.credits as number, priceVnd: row.priceVnd as number };
  });
}

/**
 * Fake mode boots only when APP_ENV is development or test (an explicit allow-list); unset PAYMENT_MODE elsewhere is sandbox.
 * A sandbox provider with no keys is omitted from the pack list; the process still boots.
 */
export function parsePaymentConfig(env: NodeJS.ProcessEnv): PaymentConfig {
  const appEnv = env.APP_ENV?.trim() || "";
  const devLike = appEnv === "development" || appEnv === "test";
  // Unset means fake only where fake may run; elsewhere it means sandbox, which lists no gateway until keys are set,
  // so a deployment without payment settings still boots.
  const modeRaw = env.PAYMENT_MODE?.trim().toLowerCase() || (devLike ? "fake" : "sandbox");
  if (modeRaw !== "fake" && modeRaw !== "sandbox") throw new Error("PAYMENT_MODE must be fake or sandbox");
  if (modeRaw === "fake" && !devLike)
    throw new Error("PAYMENT_MODE=fake is allowed only when APP_ENV is development or test");

  const momoPartner = trimmed(env, "MOMO_PARTNER_CODE");
  const momoAccess = trimmed(env, "MOMO_ACCESS_KEY");
  const momoSecret = trimmed(env, "MOMO_SECRET_KEY");
  const momo = momoPartner && momoAccess && momoSecret
    ? { partnerCode: momoPartner, accessKey: momoAccess, secretKey: momoSecret, endpoint: trimmed(env, "MOMO_ENDPOINT") || "https://test-payment.momo.vn/v2/gateway/api/create" }
    : null;
  const paypalId = trimmed(env, "PAYPAL_CLIENT_ID");
  const paypalSecret = trimmed(env, "PAYPAL_CLIENT_SECRET");
  const paypalWebhook = trimmed(env, "PAYPAL_WEBHOOK_ID");
  const paypal = paypalId && paypalSecret && paypalWebhook
    ? { clientId: paypalId, clientSecret: paypalSecret, webhookId: paypalWebhook, apiBase: (trimmed(env, "PAYPAL_API_BASE") || "https://api-m.sandbox.paypal.com").replace(/\/$/, "") }
    : null;

  return {
    mode: modeRaw,
    packs: parsePaymentPacks(env.PAYMENT_PACKS),
    usdRateVnd: integer(env, "PAYMENT_USD_RATE_VND", 25_000, 1, 1_000_000),
    rateSource: "fixed-demo",
    orderTtlMin: integer(env, "PAYMENT_ORDER_TTL_MIN", 15, 1, 1440),
    publicBaseUrl: origin(trimmed(env, "PAYMENT_PUBLIC_BASE_URL") || "http://127.0.0.1:4100"),
    webBaseUrl: origin(trimmed(env, "PAYMENT_WEB_BASE_URL") || trimmed(env, "WEB_ORIGIN") || "http://localhost:5173"),
    momo: modeRaw === "sandbox" ? momo : null,
    paypal: modeRaw === "sandbox" ? paypal : null,
  };
}

/** Providers the teacher may choose. Fake mode hides the real gateways; sandbox hides a gateway with no keys. */
export function listedProviders(config: PaymentConfig): PaymentProviderName[] {
  if (config.mode === "fake") return ["FAKE"];
  const names: PaymentProviderName[] = [];
  if (config.momo) names.push("MOMO");
  if (config.paypal) names.push("PAYPAL");
  return names;
}

/** The dev simulate route. Production, pilot and staging always miss, and so does a non-fake mode. */
export function simulateAllowed(env: NodeJS.ProcessEnv, mode: PaymentMode) {
  const appEnv = env.APP_ENV ?? "";
  return mode === "fake" && env.NODE_ENV !== "production" && !["pilot", "staging", "production"].includes(appEnv);
}
