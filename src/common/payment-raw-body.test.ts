import { createServer } from "node:http";
import express from "express";
import { describe, expect, it } from "vitest";
import { capturePaymentRawBody } from "./payment-raw-body";

describe("payment raw body", () => {
  it("keeps the exact bytes of a payment notification and ignores other routes", async () => {
    const app = express();
    app.use(express.json({ verify: capturePaymentRawBody }));
    const seen: { payment?: Buffer; other?: Buffer } = {};
    app.post("/api/payments/momo/ipn", (req, res) => {
      seen.payment = (req as { rawBody?: Buffer }).rawBody;
      res.end("ok");
    });
    app.post("/api/me/credits", (req, res) => {
      seen.other = (req as { rawBody?: Buffer }).rawBody;
      res.end("ok");
    });
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const payload = Buffer.from(JSON.stringify({ amount: 50000, note: "café" }));
    await fetch(`http://127.0.0.1:${port}/api/payments/momo/ipn`, { method: "POST", headers: { "content-type": "application/json" }, body: payload });
    await fetch(`http://127.0.0.1:${port}/api/me/credits`, { method: "POST", headers: { "content-type": "application/json" }, body: payload });
    server.close();
    expect(seen.payment?.equals(payload)).toBe(true);
    expect(seen.other).toBeUndefined();
  });
});
