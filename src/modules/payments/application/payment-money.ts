import { createHash } from "node:crypto";

/** Integer ceil of priceVnd × 100 / rate. Pack 150 at 25_000 VND/USD is 540 cents ($5.40). */
export function vndToUsdCents(priceVnd: number, rateVndPerUsd: number) {
  return Math.floor((priceVnd * 100 + rateVndPerUsd - 1) / rateVndPerUsd);
}

/** Two-decimal USD string from integer cents. Never formats through a float. */
export function formatUsdFromCents(cents: number) {
  const whole = Math.floor(cents / 100);
  return `${whole}.${String(cents % 100).padStart(2, "0")}`;
}

/** Parses a PayPal `value` ("5.40") back to cents. Anything that is not exactly two decimals is rejected. */
export function parseDecimalToMinor(value: string): number | null {
  const match = /^(\d+)\.(\d{2})$/.exec(value);
  if (!match) return null;
  return Number(match[1]) * 100 + Number(match[2]);
}

export function sha256(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

const FORMULA = /^[=+\-@\t\r]/;

/** Prefixes a spreadsheet formula and quotes a cell that contains a comma, quote or newline. */
export function escapeCsvCell(value: string) {
  const safe = FORMULA.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export type CsvOrder = {
  id: string;
  createdAt: Date;
  paidAt: Date | null;
  teacher: { id: string; fullName: string; email: string | null };
  packId: string;
  credits: number;
  priceVnd: number;
  provider: string;
  currency: string;
  amountMinor: number;
  status: string;
  providerTxnId: string | null;
  creditTransactionId: string | null;
};

/** UTF-8 BOM and CRLF so Excel opens Vietnamese names. Every cell is formula-escaped. */
export function paymentsCsv(rows: CsvOrder[]) {
  const header = ["id", "createdAt", "paidAt", "teacherId", "teacherName", "teacherEmail", "packId", "credits", "priceVnd", "provider", "currency", "amountMinor", "status", "providerTxnId", "creditTransactionId"];
  const lines = [header.join(",")];
  for (const row of rows) {
    const cells = [
      row.id,
      row.createdAt.toISOString(),
      row.paidAt ? row.paidAt.toISOString() : "",
      row.teacher.id,
      row.teacher.fullName,
      row.teacher.email ?? "",
      row.packId,
      String(row.credits),
      String(row.priceVnd),
      row.provider,
      row.currency,
      String(row.amountMinor),
      row.status,
      row.providerTxnId ?? "",
      row.creditTransactionId ?? "",
    ];
    lines.push(cells.map(escapeCsvCell).join(","));
  }
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}
