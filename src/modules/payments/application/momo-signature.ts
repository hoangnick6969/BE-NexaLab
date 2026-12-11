import { createHmac, timingSafeEqual } from "node:crypto";

export type MomoKeys = { accessKey: string; secretKey: string; partnerCode: string };

const CREATE_FIELDS = ["accessKey", "amount", "extraData", "ipnUrl", "orderId", "orderInfo", "partnerCode", "redirectUrl", "requestId", "requestType"] as const;

/** Documented captureWallet raw string (this order, not alphabetical). */
export function momoCreateRaw(fields: Record<(typeof CREATE_FIELDS)[number], string>) {
  return CREATE_FIELDS.map((name) => `${name}=${fields[name]}`).join("&");
}

export function momoSign(raw: string, secretKey: string) {
  return createHmac("sha256", secretKey).update(raw).digest("hex");
}

const IPN_FIELDS = ["accessKey", "amount", "extraData", "message", "orderId", "orderInfo", "orderType", "partnerCode", "payType", "requestId", "responseTime", "resultCode", "transId"] as const;

/** Documented IPN raw string: the fields above, already in MoMo's alphabetical order. */
export function momoIpnRaw(fields: Record<string, string>) {
  return IPN_FIELDS.map((name) => `${name}=${fields[name] ?? ""}`).join("&");
}

function sameHex(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export type MomoIpn = {
  orderId: string;
  requestId: string;
  transId: string;
  resultCode: number;
  amount: string;
  message: string;
};

/**
 * Checks partnerCode and the IPN HMAC. A length mismatch is a failed check, not an exception.
 * resultCode 0 is captured, 9000 is authorized-but-not-captured, anything else failed.
 */
export function verifyMomoIpn(body: Record<string, unknown>, keys: MomoKeys): { ok: true; ipn: MomoIpn } | { ok: false } {
  if (String(body.partnerCode ?? "") !== keys.partnerCode) return { ok: false };
  const fields: Record<string, string> = { accessKey: keys.accessKey };
  for (const name of IPN_FIELDS) if (name !== "accessKey") fields[name] = body[name] === undefined || body[name] === null ? "" : String(body[name]);
  const signature = typeof body.signature === "string" ? body.signature : "";
  if (!sameHex(signature, momoSign(momoIpnRaw(fields), keys.secretKey))) return { ok: false };
  const resultCode = Number(fields.resultCode);
  if (!Number.isInteger(resultCode)) return { ok: false };
  return { ok: true, ipn: { orderId: fields.orderId, requestId: fields.requestId, transId: fields.transId, resultCode, amount: fields.amount, message: fields.message } };
}
