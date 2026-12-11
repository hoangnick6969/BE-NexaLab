// Acceptance 1-4, 6 and 7 of F3 against an isolated database and a running API
// (PAYMENT_MODE=fake, APP_ENV=development|test, AI_CREDITS_ENABLED=true).
import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { hash } from "argon2";
import { simulateAllowed } from "../src/config/payments";
import { vndToUsdCents } from "../src/modules/payments/application/payment-money";
import { settlePayment } from "../src/modules/payments/application/payment-settlement";
import { deletionBlockers } from "../src/modules/users/application/admin-policy";
import { reconcileCredits } from "../src/modules/ai/application/credits-reconcile";

const loopback = (value) => {
  try {
    const url = new URL(value);
    return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname.toLowerCase()) ? `${url.hostname}:${url.port || "5432"}${url.pathname}` : null;
  } catch {
    return null;
  }
};
const isolated = loopback(process.env.NEXALAB_ISOLATED_DATABASE_URL ?? "");
if (!isolated || loopback(process.env.DATABASE_URL ?? "") !== isolated || loopback(process.env.DIRECT_URL ?? "") !== isolated)
  throw new Error("F3 integration requires one isolated loopback database for all database URLs");

const db = new PrismaClient();
const origin = process.env.TEST_API ?? "http://127.0.0.1:4100/api";
const prefix = `f3${Date.now().toString(36)}`;
const password = `F3-${randomUUID()}!`;
const users = [];

async function api(path, method = "GET", token, body, headers = {}) {
  const res = await fetch(origin + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  // CSV and other non-JSON bodies are returned as text only (fetch's text() already strips the UTF-8 BOM).
  const isJson = (res.headers.get("content-type") ?? "").includes("application/json");
  return { status: res.status, data: text && isJson ? JSON.parse(text) : null, text, contentType: res.headers.get("content-type") };
}

async function fixture(label, role = "TEACHER") {
  const identity = role === "STUDENT" ? { username: `${prefix}${label}`.slice(0, 32) } : { email: `${prefix}-${label}@example.test` };
  const row = await db.user.create({
    data: { ...identity, fullName: label === "formula" ? "=1+1" : label, role, status: "active", passwordHash: await hash(password), consentAt: new Date() },
  });
  users.push(row.id);
  if (role === "STUDENT") {
    const login = await api("/auth/student/login", "POST", null, { username: row.username, password });
    assert.equal(login.status, 201, JSON.stringify(login.data));
    return { id: row.id, token: login.data.accessToken };
  }
  const login = await api(role === "ADMIN" ? "/auth/admin/login" : "/auth/login", "POST", null, { email: row.email, password });
  assert.equal(login.status, 201, JSON.stringify(login.data));
  return { id: row.id, token: login.data.accessToken };
}

const key = () => ({ "Idempotency-Key": randomUUID().replace(/-/g, "") });

try {
  assert.equal(vndToUsdCents(135_000, 25_000), 540);
  assert.equal(simulateAllowed({ APP_ENV: "production", NODE_ENV: "production" }, "fake"), false);

  const teacher = await fixture("teacher");
  const other = await fixture("other");
  const admin = await fixture("admin", "ADMIN");
  const student = await fixture("student", "STUDENT");
  const parent = await fixture("parent", "PARENT");
  const mine = await api("/me/credits", "GET", teacher.token);
  assert.equal(mine.status, 200);
  const started = mine.data.available;

  const packs = await api("/credit-packs", "GET", teacher.token);
  assert.equal(packs.status, 200);
  assert.equal(packs.data.mode, "fake");
  assert.deepEqual(packs.data.providers, ["FAKE"]);
  assert.equal(packs.data.packs.find((pack) => pack.id === "pack-150").usd.amountCents, 540);

  const created = await api("/me/credit-orders", "POST", teacher.token, { packId: "pack-50", provider: "FAKE" }, key());
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.status, "PENDING");
  assert.ok(String(created.data.qrDataUrl).startsWith("data:image/png"));
  const paid = await api(`/dev/payments/${created.data.id}/simulate`, "POST", teacher.token, { outcome: "PAID" });
  assert.equal(paid.data.outcome, "GRANTED");
  assert.equal(paid.data.order.status, "PAID");
  const again = await api(`/dev/payments/${created.data.id}/simulate`, "POST", teacher.token, { outcome: "DUPLICATE" });
  assert.equal(again.data.outcome, "DUPLICATE");
  const after = await api("/me/credits", "GET", teacher.token);
  assert.equal(after.data.available, started + 50);
  assert.ok(after.data.transactions.some((row) => row.origin === "PAYMENT"));

  const mismatch = await api("/me/credit-orders", "POST", teacher.token, { packId: "pack-50", provider: "FAKE" }, key());
  const mismatched = await api(`/dev/payments/${mismatch.data.id}/simulate`, "POST", teacher.token, { outcome: "MISMATCH" });
  assert.equal(mismatched.data.order.status, "AMOUNT_MISMATCH");
  const failed = await api("/me/credit-orders", "POST", teacher.token, { packId: "pack-50", provider: "FAKE" }, key());
  assert.equal((await api(`/dev/payments/${failed.data.id}/simulate`, "POST", teacher.token, { outcome: "FAILED" })).data.order.status, "FAILED");
  assert.equal((await api("/me/credits", "GET", teacher.token)).data.available, started + 50);

  const late = await api("/me/credit-orders", "POST", teacher.token, { packId: "pack-50", provider: "FAKE" }, key());
  await db.paymentOrder.update({ where: { id: late.data.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
  const expiredCapture = await api(`/me/credit-orders/${late.data.id}/capture`, "POST", teacher.token, {});
  assert.equal(expiredCapture.status, 409);
  assert.equal(expiredCapture.data.code, "PAYMENT_QUOTE_EXPIRED");
  await db.paymentOrder.update({ where: { id: late.data.id }, data: { status: "EXPIRED" } });
  assert.equal((await api(`/dev/payments/${late.data.id}/simulate`, "POST", teacher.token, { outcome: "PAID" })).data.outcome, "GRANTED");

  const usd = await db.paymentOrder.create({
    data: {
      teacherId: teacher.id, packId: "pack-150", credits: 150, priceVnd: 135_000, provider: "PAYPAL", status: "PENDING",
      currency: "USD", amountMinor: 540, providerOrderId: `pp-${prefix}`, idempotencyKey: randomUUID().replace(/-/g, ""),
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
  const short = await settlePayment(db, {
    provider: "PAYPAL", payloadSha256: "f3-short", verified: true,
    payment: { providerEventId: `paypal-capture:${prefix}-short`, providerOrderId: usd.providerOrderId, providerTxnId: "cap-short", status: "PAID", currency: "USD", amountMinor: 539 },
  });
  assert.equal(short.outcome, "MISMATCH");
  const euro = await db.paymentOrder.create({
    data: {
      teacherId: teacher.id, packId: "pack-150", credits: 150, priceVnd: 135_000, provider: "PAYPAL", status: "PENDING",
      currency: "USD", amountMinor: 540, providerOrderId: `eu-${prefix}`, idempotencyKey: randomUUID().replace(/-/g, ""),
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
  const foreign = await settlePayment(db, {
    provider: "PAYPAL", payloadSha256: "f3-eur", verified: true,
    payment: { providerEventId: `paypal-capture:${prefix}-eur`, providerOrderId: euro.providerOrderId, providerTxnId: "cap-eur", status: "PAID", currency: "EUR", amountMinor: 540 },
  });
  assert.equal(foreign.outcome, "MISMATCH");
  assert.equal((await api("/me/credits", "GET", teacher.token)).data.available, started + 100);

  const hidden = await api(`/me/credit-orders/${created.data.id}`, "GET", other.token);
  assert.equal(hidden.status, 404);
  assert.equal(hidden.data.code, "PAYMENT_ORDER_NOT_FOUND");
  assert.equal((await api("/me/credit-orders", "POST", student.token, { packId: "pack-50", provider: "FAKE" }, key())).status, 403);
  assert.equal((await api("/me/credit-orders", "POST", parent.token, { packId: "pack-50", provider: "FAKE" }, key())).status, 403);

  // The suite runs on a shared, reused test database: compare month revenue before/after, not absolute values.
  const monthRevenue = (data, month) => data.months.find((m) => m.month === month).revenueVnd;
  const before = (await api("/admin/payments/summary?year=2026", "GET", admin.token)).data;
  const boundaryTeacher = await fixture("formula");
  for (const [id, paidAt, priceVnd] of [
    [`nov-${prefix}`, new Date("2026-11-30T16:30:00Z"), 11111],
    [`dec-${prefix}`, new Date("2026-11-30T17:30:00Z"), 22222],
  ]) {
    const order = await db.paymentOrder.create({
      data: {
        id, teacherId: boundaryTeacher.id, packId: "pack-50", credits: 1, priceVnd, provider: "FAKE", status: "PENDING",
        currency: "VND", amountMinor: priceVnd, providerOrderId: `boundary-${id}`, idempotencyKey: randomUUID().replace(/-/g, ""),
        expiresAt: new Date("2026-12-01T00:00:00Z"),
      },
    });
    const settled = await settlePayment(db, {
      provider: "FAKE", payloadSha256: id, verified: true,
      payment: { providerEventId: `fake:${id}:PAID`, providerOrderId: order.providerOrderId, providerTxnId: `txn-${id}`, status: "PAID", currency: "VND", amountMinor: priceVnd },
    });
    assert.equal(settled.outcome, "GRANTED");
    await db.paymentOrder.update({ where: { id }, data: { paidAt } });
  }
  const summary = await api("/admin/payments/summary?year=2026", "GET", admin.token);
  assert.equal(summary.status, 200, JSON.stringify(summary.data));
  // 2026-11-30T16:30Z is 23:30 on 30/11 in Vietnam (November); 17:30Z is 00:30 on 01/12 (December).
  assert.equal(monthRevenue(summary.data, 11) - monthRevenue(before, 11), 11111);
  assert.equal(monthRevenue(summary.data, 12) - monthRevenue(before, 12), 22222);
  assert.ok(summary.data.needsReviewCount >= 2);
  const csv = await api("/admin/payments/orders.csv?month=2026-11", "GET", admin.token);
  assert.equal(csv.status, 200);
  assert.ok(csv.text.includes(`nov-${prefix}`));
  assert.ok(csv.text.includes("'=1+1"));
  assert.ok(!csv.text.includes("\n=1+1"));

  assert.ok((await deletionBlockers(db, teacher.id)).paymentOrders > 0);
  const [accounts, transactions, entries, jobs, prices, everyone, paymentOrders] = await Promise.all([
    db.creditAccount.findMany({ select: { id: true, kind: true, ownerId: true, balance: true } }),
    db.creditTransaction.findMany({ select: { id: true, kind: true, aiJobId: true, actorId: true, systemKey: true } }),
    db.creditEntry.findMany({ select: { id: true, transactionId: true, accountId: true, amount: true } }),
    db.aiJob.findMany({ select: { id: true, status: true, estimatedCredits: true, chargedCredits: true, pricingVersionId: true } }),
    db.pricingVersion.findMany({ select: { id: true } }),
    db.user.findMany({ select: { id: true } }),
    db.paymentOrder.findMany({ select: { id: true, status: true, credits: true, creditTransactionId: true } }),
  ]);
  const report = reconcileCredits({ accounts, transactions, entries, jobs, pricingVersionIds: prices.map((row) => row.id), userIds: everyone.map((row) => row.id), paymentOrders });
  assert.equal(report.ok, true, JSON.stringify(report.violations));
  console.log("F3 top-up integration passed");
} finally {
  await db.$disconnect();
}
