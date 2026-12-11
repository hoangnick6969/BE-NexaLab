import type { IncomingMessage } from "node:http";

type RawRequest = IncomingMessage & { originalUrl?: string; rawBody?: Buffer };

/**
 * Keeps the exact request bytes for payment notifications. Express would otherwise
 * expose only the re-parsed JSON, which is not what MoMo and PayPal signed.
 */
export function capturePaymentRawBody(req: RawRequest, _res: unknown, buf: Buffer) {
  const path = req.originalUrl?.split("?")[0] ?? "";
  if (path.startsWith("/api/payments/")) req.rawBody = Buffer.from(buf);
}
