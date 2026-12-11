import { BadRequestException, Inject, Injectable } from "@nestjs/common";
import { z } from "zod";
import { cursorWhere, encodeCursor, limit } from "../../../common/admin-api";
import { Db } from "../../../db/db";
import { paymentsCsv, type CsvOrder } from "./payment-money";
import { summarizeRevenue, vnMonthKey, vnMonthOf, vnMonthRange, vnMonthStart } from "./payment-month";

const STATUSES = ["PENDING", "PAID", "EXPIRED", "FAILED", "CANCELLED", "AMOUNT_MISMATCH"] as const;
const PROVIDERS = ["MOMO", "PAYPAL", "FAKE"] as const;
const REVIEW = ["UNMATCHED", "MISMATCH", "REJECTED_SIGNATURE"] as const;

const ordersQuery = z.object({
  month: z.string().optional(),
  status: z.enum(STATUSES).optional(),
  provider: z.enum(PROVIDERS).optional(),
  q: z.string().trim().max(200).optional(),
  cursor: z.string().optional(),
  limit: limit.optional(),
});

const monthInvalid = () => new BadRequestException({ code: "PAYMENT_MONTH_INVALID", message: "Tháng phải là YYYY-MM" });

function monthClause(month: string, status?: (typeof STATUSES)[number]) {
  let range: { start: Date; end: Date };
  try {
    range = vnMonthRange(month);
  } catch {
    throw monthInvalid();
  }
  if (status === "PAID") return { status: "PAID" as const, paidAt: { gte: range.start, lt: range.end } };
  if (status) return { status, createdAt: { gte: range.start, lt: range.end } };
  return {
    OR: [
      { status: "PAID" as const, paidAt: { gte: range.start, lt: range.end } },
      { NOT: { status: "PAID" as const }, createdAt: { gte: range.start, lt: range.end } },
    ],
  };
}

/** Shifts a createdAt keyset cursor onto another timestamp column (receivedAt for events). */
function cursorOn(cursor: string | undefined, field: "createdAt" | "receivedAt") {
  const where = cursorWhere(cursor) as { OR?: Array<Record<string, unknown>> };
  if (!where.OR) return {};
  return {
    OR: where.OR.map((clause) => {
      const next: Record<string, unknown> = {};
      if ("createdAt" in clause) next[field] = clause.createdAt;
      if ("id" in clause) next.id = clause.id;
      return next;
    }),
  };
}

function orderRow(row: any) {
  return {
    id: row.id,
    createdAt: row.createdAt,
    paidAt: row.paidAt,
    teacher: { id: row.teacher.id, fullName: row.teacher.fullName, email: row.teacher.email },
    packId: row.packId,
    credits: row.credits,
    priceVnd: row.priceVnd,
    provider: row.provider,
    currency: row.currency,
    amountMinor: row.amountMinor,
    status: row.status,
    providerTxnId: row.providerTxnId,
    creditTransactionId: row.creditTransactionId,
  };
}

/** Admin revenue. Money comes from paid orders in the Vietnam month of paidAt, never from starter or admin grants. */
@Injectable()
export class PaymentAdminService {
  constructor(@Inject(Db) private db: Db) {}

  async summary(query: unknown) {
    const year = z.object({ year: z.coerce.number().int().min(2000).max(2100).optional() }).parse(query ?? {}).year ?? vnMonthOf(new Date()).year;
    const now = new Date();
    const current = vnMonthOf(now);
    const previous = current.month === 1 ? { year: current.year - 1, month: 12 } : { year: current.year, month: current.month - 1 };
    const windows = [vnMonthStart(year, 1), vnMonthStart(current.year, current.month), vnMonthStart(previous.year, previous.month)];
    const yearEnd = vnMonthStart(year + 1, 1);
    const [paid, mismatched, events] = await Promise.all([
      this.db.paymentOrder.findMany({
        where: {
          status: "PAID",
          OR: [
            { paidAt: { gte: windows[0], lt: yearEnd } },
            { paidAt: { gte: windows[1], lt: current.month === 12 ? vnMonthStart(current.year + 1, 1) : vnMonthStart(current.year, current.month + 1) } },
            { paidAt: { gte: windows[2], lt: previous.month === 12 ? vnMonthStart(previous.year + 1, 1) : vnMonthStart(previous.year, previous.month + 1) } },
          ],
        },
        select: { status: true, priceVnd: true, credits: true, currency: true, amountMinor: true, paidAt: true, createdAt: true },
      }),
      this.db.paymentOrder.findMany({
        where: { status: "AMOUNT_MISMATCH", createdAt: { gte: windows[0], lt: yearEnd } },
        select: { status: true, priceVnd: true, credits: true, currency: true, amountMinor: true, paidAt: true, createdAt: true },
      }),
      this.db.paymentEvent.findMany({
        where: { outcome: "UNMATCHED", receivedAt: { gte: windows[0], lt: yearEnd } },
        select: { outcome: true, receivedAt: true },
      }),
    ]);
    return summarizeRevenue({ year, orders: [...paid, ...mismatched], events, now });
  }

  async orders(query: unknown) {
    const parsed = ordersQuery.parse(query ?? {});
    const where = this.where(parsed);
    const take = parsed.limit ?? 25;
    const rows = await this.db.paymentOrder.findMany({
      where,
      include: { teacher: { select: { id: true, fullName: true, email: true } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: take + 1,
    });
    const items = rows.slice(0, take).map(orderRow);
    return { items, nextCursor: rows.length > take ? encodeCursor(items[items.length - 1]) : null };
  }

  async csv(query: unknown) {
    const parsed = ordersQuery.parse(query ?? {});
    const rows = await this.db.paymentOrder.findMany({
      where: this.where(parsed),
      include: { teacher: { select: { id: true, fullName: true, email: true } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 10_000,
    });
    return paymentsCsv(rows.map(orderRow) as CsvOrder[]);
  }

  async events(query: unknown) {
    const parsed = z.object({ outcome: z.enum(REVIEW).optional(), cursor: z.string().optional(), limit: limit.optional() }).parse(query ?? {});
    const take = parsed.limit ?? 25;
    const rows = await this.db.paymentEvent.findMany({
      where: { outcome: parsed.outcome ?? { in: [...REVIEW] }, ...cursorOn(parsed.cursor, "receivedAt") },
      orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
      select: { id: true, orderId: true, provider: true, outcome: true, receivedAt: true },
      take: take + 1,
    });
    const items = rows.slice(0, take);
    return { items, nextCursor: rows.length > take ? encodeCursor({ createdAt: items[items.length - 1].receivedAt, id: items[items.length - 1].id }) : null };
  }

  private where(parsed: z.infer<typeof ordersQuery>) {
    const month = parsed.month ?? vnMonthKey(new Date());
    const filters: Record<string, unknown>[] = [monthClause(month, parsed.status)];
    if (parsed.provider) filters.push({ provider: parsed.provider });
    if (parsed.q) {
      filters.push({
        OR: [
          { id: { contains: parsed.q, mode: "insensitive" } },
          { providerTxnId: { contains: parsed.q, mode: "insensitive" } },
          { teacher: { fullName: { contains: parsed.q, mode: "insensitive" } } },
          { teacher: { email: { contains: parsed.q, mode: "insensitive" } } },
        ],
      });
    }
    const cursor = cursorWhere(parsed.cursor);
    if (Object.keys(cursor).length) filters.push(cursor);
    return { AND: filters };
  }
}
