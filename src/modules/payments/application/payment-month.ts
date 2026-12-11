/** Vietnam wall-clock month of an absolute instant. Matches `(paidAt AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh'`. */
export function vnMonthOf(instant: Date): { year: number; month: number } {
  const formatted = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit" }).format(instant);
  const [year, month] = formatted.slice(0, 7).split("-").map(Number);
  return { year, month };
}

/** Inclusive start of a Vietnam calendar month, as an absolute instant (00:00 +07:00). */
export function vnMonthStart(year: number, month: number) {
  return new Date(`${year}-${String(month).padStart(2, "0")}-01T00:00:00+07:00`);
}

export function vnMonthKey(instant: Date) {
  const { year, month } = vnMonthOf(instant);
  return `${year}-${String(month).padStart(2, "0")}`;
}

/** [start, end) for `YYYY-MM` in Asia/Ho_Chi_Minh. Paid rows use paidAt; other statuses use createdAt. */
export function vnMonthRange(month: string): { start: Date; end: Date } {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  const year = Number(match?.[1]);
  const mon = Number(match?.[2]);
  if (!match || mon < 1 || mon > 12) throw new Error("MONTH_INVALID");
  const start = vnMonthStart(year, mon);
  const end = mon === 12 ? vnMonthStart(year + 1, 1) : vnMonthStart(year, mon + 1);
  return { start, end };
}

export type RevenueOrder = {
  status: string;
  priceVnd: number;
  credits: number;
  currency: string;
  amountMinor: number;
  paidAt: Date | null;
  createdAt: Date;
};

export type RevenueEvent = { outcome: string; receivedAt: Date };

/**
 * Monthly revenue is the sum of `priceVnd` on PAID orders, bucketed by the Vietnam month of `paidAt`.
 * `currentMonth` follows the clock (January compares with December of the previous year). `changePct` is null
 * when the previous month earned nothing, so the UI does not divide by zero.
 */
export function summarizeRevenue(input: { year: number; orders: RevenueOrder[]; events: RevenueEvent[]; now: Date }) {
  const months = Array.from({ length: 12 }, (_, index) => ({ month: index + 1, revenueVnd: 0, paidOrders: 0, creditsSold: 0, usdCents: 0 }));
  const paidIn = (year: number, month: number) =>
    input.orders.filter((order) => {
      if (order.status !== "PAID" || !order.paidAt) return false;
      const parts = vnMonthOf(order.paidAt);
      return parts.year === year && parts.month === month;
    });
  for (let month = 1; month <= 12; month++) {
    const bucket = months[month - 1];
    for (const order of paidIn(input.year, month)) {
      bucket.revenueVnd += order.priceVnd;
      bucket.paidOrders += 1;
      bucket.creditsSold += order.credits;
      if (order.currency === "USD") bucket.usdCents += order.amountMinor;
    }
  }
  const totals = months.reduce(
    (sum, month) => ({
      revenueVnd: sum.revenueVnd + month.revenueVnd,
      paidOrders: sum.paidOrders + month.paidOrders,
      creditsSold: sum.creditsSold + month.creditsSold,
      usdCents: sum.usdCents + month.usdCents,
    }),
    { revenueVnd: 0, paidOrders: 0, creditsSold: 0, usdCents: 0 },
  );
  const current = vnMonthOf(input.now);
  const previous = current.month === 1 ? { year: current.year - 1, month: 12 } : { year: current.year, month: current.month - 1 };
  const revenueVnd = paidIn(current.year, current.month).reduce((sum, order) => sum + order.priceVnd, 0);
  const previousRevenueVnd = paidIn(previous.year, previous.month).reduce((sum, order) => sum + order.priceVnd, 0);
  const changePct = previousRevenueVnd === 0 ? null : Math.round(((revenueVnd - previousRevenueVnd) * 100) / previousRevenueVnd);
  const needsReviewCount =
    input.orders.filter((order) => order.status === "AMOUNT_MISMATCH" && vnMonthOf(order.createdAt).year === input.year).length +
    input.events.filter((event) => event.outcome === "UNMATCHED" && vnMonthOf(event.receivedAt).year === input.year).length;
  return { year: input.year, months, totals, currentMonth: { revenueVnd, previousRevenueVnd, changePct }, needsReviewCount };
}
