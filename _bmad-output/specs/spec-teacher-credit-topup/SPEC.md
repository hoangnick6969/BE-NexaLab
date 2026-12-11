---
id: SPEC-teacher-credit-topup
status: implemented with the fake provider and verified (2026-12-11, isolated DB); MoMo/PayPal sandbox adapters unit-tested, live sandbox run needs owner keys + public URL
feature: F3 of the order F2 (starter credits, done) → F1 (TAI-08 prompt workspace, done) → F3 (credit top-up)
companions:
  - DECISIONS.md (owner decisions, PayPal conversion rule)
  - ../spec-teacher-starter-credits/SPEC.md (systemKey, origin PAYMENT)
  - ../spec-teacher-ai-credits/ (TAI-05 ledger)
---

# F3 — Teachers top up AI credits by scanning a payment QR (MoMo, PayPal); admin sees monthly revenue

## Tóm tắt (VI)

Giáo viên bấm **"Nạp tín dụng"**, chọn gói (demo: 50 / 150 / 500 tín dụng), chọn **MoMo** hoặc **PayPal**, rồi **quét mã QR** bằng điện thoại (MoMo: QR thanh toán của MoMo; PayPal: QR mở trang thanh toán PayPal, hoặc bấm nút trên máy tính). Khi cổng thanh toán xác nhận, hệ thống **tự cộng tín dụng** một lần duy nhất, kể cả khi cổng gửi xác nhận nhiều lần. PayPal không nhận VND nên đơn PayPal tính bằng USD theo **tỷ giá chốt trên đơn**; tín dụng luôn tính theo gói VND. Trang quản trị có tab **"Doanh thu"**: doanh thu từng tháng (giờ Việt Nam), số đơn, tín dụng đã bán, danh sách đơn có lọc và xuất CSV. Chỉ là bản demo UAT: chạy sandbox hoặc **cổng giả lập** (không tiền thật).

## Scope

In: packs, payment orders, MoMo (captureWallet QR) and PayPal (Orders v2, USD) adapters behind one provider port, a **fake provider** for dev/test/E2E, webhooks/IPN with signature checks, idempotent ledger grant, teacher top-up UI, admin revenue tab.
Out: refunds through the provider API (admin does a manual signed ADJUST, as today), invoices/VAT, real money/production keys, other providers.

## Decisions carried over (DECISIONS.md)

UAT only; MoMo + PayPal; PayPal in USD with a locked quote (rate snapshot, `ceil` to cents, 15-minute expiry, exact amount check); grant through `systemKey = payment:<provider>:<orderId>`; revenue from paid orders, never from credit grants.

## Contract

### Configuration

- `PAYMENT_MODE` = `fake` | `sandbox` (default `fake`; `fake` is refused when `APP_ENV` is pilot/staging/production, like the fake AI provider).
- `PAYMENT_PACKS` JSON, default `[{"id":"pack-50","credits":50,"priceVnd":50000},{"id":"pack-150","credits":150,"priceVnd":135000},{"id":"pack-500","credits":500,"priceVnd":400000}]`; validated at boot (unique ids, positive integers).
- `PAYMENT_USD_RATE_VND` (default 25000; `rateSource = "fixed-demo"`), `PAYMENT_ORDER_TTL_MIN` (default 15), `PAYMENT_PUBLIC_BASE_URL` (where providers send IPN/webhooks and return URLs).
- MoMo sandbox: `MOMO_PARTNER_CODE`, `MOMO_ACCESS_KEY`, `MOMO_SECRET_KEY`, `MOMO_ENDPOINT` (default `https://test-payment.momo.vn/v2/gateway/api/create`). PayPal sandbox: `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `PAYPAL_WEBHOOK_ID`, `PAYPAL_API_BASE` (default `https://api-m.sandbox.paypal.com`). Placeholders only in `.env.example`; a provider whose keys are missing is hidden from `GET /credit-packs` in sandbox mode.

### Data (expand-only migration; new module `src/modules/payments`, which may import `ai/application` ledger helpers — it sits above `ai` in the import order)

```prisma
enum PaymentProvider { MOMO PAYPAL FAKE }
enum PaymentOrderStatus { PENDING PAID EXPIRED FAILED CANCELLED AMOUNT_MISMATCH }

model PaymentOrder {
  id                  String             @id @default(cuid())
  teacherId           String
  teacher             User               @relation(fields: [teacherId], references: [id])
  packId              String
  credits             Int
  priceVnd            Int
  provider            PaymentProvider
  status              PaymentOrderStatus @default(PENDING)
  currency            String             // "VND" | "USD"
  amountMinor         Int                // VND đồng, or USD cents
  rateVndPerUsd       Int?               // PayPal only
  rateSource          String?
  rateFetchedAt       DateTime?
  providerOrderId     String?            // MoMo orderId / PayPal order id
  providerTxnId       String?            // MoMo transId / PayPal capture id
  payUrl              String?            // MoMo payUrl / PayPal approve link
  expiresAt           DateTime
  paidAt              DateTime?
  failureReason       String?
  creditTransactionId String?            @unique
  idempotencyKey      String
  createdAt           DateTime           @default(now())
  updatedAt           DateTime           @updatedAt
  events              PaymentEvent[]
  @@unique([teacherId, idempotencyKey])
  @@unique([provider, providerOrderId])
  @@index([status, paidAt])
  @@index([teacherId, createdAt])
}

model PaymentEvent {
  id              String          @id @default(cuid())
  provider        PaymentProvider
  providerEventId String          // MoMo `${orderId}:${transId}:${resultCode}`; PayPal webhook event id; fake: generated
  orderId         String?
  order           PaymentOrder?   @relation(fields: [orderId], references: [id])
  payloadSha256   String
  verified        Boolean
  outcome         String          // GRANTED | DUPLICATE | MISMATCH | FAILED | UNMATCHED | REJECTED_SIGNATURE | IGNORED
  receivedAt      DateTime        @default(now())
  @@unique([provider, providerEventId])
}
```

No raw provider payload is stored (only its SHA-256), so no payer personal data is kept.

### Provider port (`payments/application/payment-provider.ts`)

```ts
interface PaymentProviderAdapter {
  name: "MOMO" | "PAYPAL" | "FAKE";
  createPayment(order): Promise<{ providerOrderId: string; payUrl: string; qrContent: string }>;
  // Verifies the signature and returns a normalized result, or null when the signature is invalid.
  parseNotification(rawBody: Buffer, headers: Record<string, string>): Promise<NormalizedPayment | null>;
  capture?(order): Promise<NormalizedPayment>; // PayPal only
}
type NormalizedPayment = { providerEventId: string; providerOrderId: string; providerTxnId: string | null; status: "PAID" | "FAILED"; currency: "VND" | "USD"; amountMinor: number };
```

- **MoMo** (`captureWallet`): create request signed HMAC-SHA256 with the documented raw-signature field order; `orderId = order.id`, `requestId = order.id`, `amount = priceVnd`, `orderInfo = "NexaLab nạp <credits> tín dụng"`, `ipnUrl = PAYMENT_PUBLIC_BASE_URL + /api/payments/momo/ipn`, `redirectUrl = FE /credits?order=<id>`; `qrContent = qrCodeUrl ?? payUrl`. IPN: recompute HMAC over the documented field list with the secret key, `resultCode === 0` ⇒ PAID, respond `204`.
- **PayPal** (Orders v2): OAuth client-credentials token (cached until expiry); create `intent=CAPTURE`, one purchase unit `custom_id = order.id`, `amount = { currency_code: "USD", value: cents/100 with 2 decimals }`, `return_url = FE /credits?order=<id>&paypal=return`; `qrContent = approve link`. Capture: `POST /v2/checkout/orders/{id}/capture` after the buyer approves (called by our capture route); webhook `PAYMENT.CAPTURE.COMPLETED` verified with `POST /v1/notifications/verify-webhook-signature` (`PAYPAL_WEBHOOK_ID`) as a backup path.
- **Fake** (dev/test only): `providerOrderId = "fake-" + order.id`, `payUrl = FE /dev/pay/<orderId>`, `qrContent = payUrl`; notifications are JSON signed with HMAC-SHA256 using a per-process random secret, produced only by the dev simulate route.

### Grant (one transaction, `payments/application/payment-settlement.ts`)

1. Insert `PaymentEvent` (unique on provider + providerEventId). A unique violation ⇒ already handled ⇒ return the recorded outcome (`DUPLICATE`), no other write.
2. Find the order by `(provider, providerOrderId)`; none ⇒ outcome `UNMATCHED` (kept for admin review).
3. `status === "FAILED"` from the provider ⇒ order `FAILED` (only if still PENDING/EXPIRED), outcome `FAILED`.
4. Amount check: `currency` and `amountMinor` must equal the order's exactly (PayPal: USD cents of the locked quote; MoMo/Fake: VND). Otherwise order `AMOUNT_MISMATCH`, outcome `MISMATCH`, no credits.
5. Conditional update `status IN (PENDING, EXPIRED) → PAID` (`paidAt = now`, `providerTxnId`); 0 rows ⇒ already PAID ⇒ `DUPLICATE`.
6. Under `lock(tx, "ai-credits:<teacherId>")`, ensure accounts, `post(tx, { kind: "GRANT", actorId: null, systemKey: "payment:<provider-lowercase>:<orderId>", reason: "Nạp tín dụng: gói <credits>", entries: [ISSUANCE −credits, TEACHER_AVAILABLE +credits] })`; store `creditTransactionId`; audit `payments.order_paid { orderId, provider, credits, priceVnd }` with actor null.
7. A payment that arrives after `expiresAt` for a still-unpaid order is still granted (the money was received); an expired PayPal quote cannot be captured (the capture route refuses `PAYMENT_QUOTE_EXPIRED`).

A sweep every minute marks PENDING orders past `expiresAt` as `EXPIRED` (no ledger effect).

### HTTP contract

Teacher (`@Roles("TEACHER")`):
| Route | Body / result |
|---|---|
| `GET /credit-packs` | `{ packs: [{ id, credits, priceVnd, usd: { amountCents, rateVndPerUsd } }], providers: ["MOMO","PAYPAL"] or ["FAKE"], mode }` |
| `POST /me/credit-orders` (Idempotency-Key) | `{ packId, provider }` → 201 `Order` incl. `payUrl`, `qrDataUrl` (PNG data URL from `qrContent`, generated server-side with `qrcode`), `expiresAt`; replay returns the same order; at most 5 PENDING orders per teacher (409 `PAYMENT_TOO_MANY_PENDING`) |
| `GET /me/credit-orders/:id` | `Order` (poll every 3 s while PENDING; stop on terminal or expiry) |
| `GET /me/credit-orders?cursor=` | history, newest first |
| `POST /me/credit-orders/:id/capture` | PayPal only, after return from approval: captures and settles; idempotent; 409 `PAYMENT_QUOTE_EXPIRED` / `PAYMENT_NOT_APPROVED` |
| `POST /me/credit-orders/:id/cancel` | PENDING → CANCELLED (a later valid payment is still granted) |

`Order = { id, packId, credits, priceVnd, provider, status, currency, amountMinor, rateVndPerUsd, expiresAt, paidAt, payUrl, qrDataUrl? (create only), createdAt }`. Another teacher's order ⇒ 404 `PAYMENT_ORDER_NOT_FOUND`.

Public (`@Public()`, raw body kept for signature checks; rate-limited):
- `POST /payments/momo/ipn` → 204 (also for duplicates); invalid signature → 400, event recorded `REJECTED_SIGNATURE`.
- `POST /payments/paypal/webhook` → 200; invalid signature → 400.

Dev only (`APP_ENV` development/test **and** `PAYMENT_MODE=fake`, else 404):
- `POST /dev/payments/:orderId/simulate` `{ outcome: "PAID" | "FAILED" | "MISMATCH" | "DUPLICATE" }` → signs a fake notification and runs it through the same handler; used by the fake pay page and E2E.

Admin (`@Roles("ADMIN")`):
- `GET /admin/payments/summary?year=2026` → `{ year, months: [{ month: 1..12, revenueVnd, paidOrders, creditsSold, usdCents }], totals: {...}, currentMonth: { revenueVnd, previousRevenueVnd, changePct } }`, months by `paidAt AT TIME ZONE 'Asia/Ho_Chi_Minh'`; revenue = sum of `priceVnd` of PAID orders.
- `GET /admin/payments/orders?month=YYYY-MM&status=&provider=&q=&cursor=` → paged rows `{ id, createdAt, paidAt, teacher: { id, fullName, email }, packId, credits, priceVnd, provider, currency, amountMinor, status, providerTxnId, creditTransactionId }`; `q` matches order id, teacher name/email, provider txn id.
- `GET /admin/payments/orders.csv?month=…` same filters, CSV (UTF-8 BOM for Excel).

### Frontend

- Teacher `/credits`: primary button **"Nạp tín dụng"** → dialog: 3 pack cards (credits, VND price, "≈ $x" for PayPal), provider choice (MoMo / PayPal; "Thanh toán giả lập" in fake mode), "Tạo mã QR" → QR step: QR image, amount (VND, and USD for PayPal with "Tỷ giá chốt 1 USD = 25.000 ₫ đến HH:mm"), countdown to expiry, "Mở trang thanh toán" link (MoMo payUrl / PayPal approve link; desktop PayPal users can click instead of scanning), status line polling; success state "Đã cộng N tín dụng" + new balance; failed / mismatch / expired states with "Tạo đơn mới". PayPal return (`?order=&paypal=return`) calls capture then shows the result. History table "Lịch sử nạp" under the credit history.
- `CreditShortNotice` `topUpSlot` → "Nạp tín dụng" button opening the same dialog (Studio, workspace, Q&A).
- Fake pay page `/dev/pay/:orderId` (dev only, teacher): order summary + buttons "Thanh toán thành công", "Sai số tiền", "Thất bại", "Gửi trùng" calling the simulate route — this is what the QR points to in fake mode, so scanning with a phone on the same network also works.
- Admin: new tab **"Doanh thu"** in `/admin`: year picker; KPI cards (doanh thu tháng này + % so với tháng trước, số đơn đã thanh toán, tín dụng đã bán, đơn cần xem lại = AMOUNT_MISMATCH + UNMATCHED events); 12-month bar chart (CSS bars, tokens only, accessible table fallback); orders table with filters (tháng, trạng thái, cổng, tìm kiếm) and "Xuất CSV"; clicking a teacher opens the existing user detail (credits panel shows the PAYMENT rows with origin label "Nạp qua thanh toán").
- Text via defineText vi/en; tokens only; dark theme; phone layout for the QR step (QR ≥ 220 px).

## Acceptance (fake provider, isolated DB, browser)

1. Teacher with 10 credits buys pack-50 via Fake: QR shown, simulate PAID → order PAID, balance 60, history row "Nạp tín dụng" (origin PAYMENT); sending the same notification again → no second grant (`DUPLICATE`).
2. Simulate MISMATCH → order AMOUNT_MISMATCH, balance unchanged, admin "cần xem lại" count +1.
3. Simulate FAILED → order FAILED, balance unchanged; expired order (TTL shortened in test) → EXPIRED; a valid late payment still grants.
4. PayPal quote: pack-150 at rate 25000 → 540 cents ($5.40); a capture/notification of 539 cents or EUR → AMOUNT_MISMATCH; expired quote capture → 409 PAYMENT_QUOTE_EXPIRED.
5. MoMo IPN with a wrong signature → 400, event REJECTED_SIGNATURE, no grant; signature unit tests use MoMo's documented sample; PayPal adapter unit-tested against recorded sandbox-shaped responses (no network in CI).
6. Admin "Doanh thu": the month's revenue equals the sum of PAID `priceVnd` (an order paid at 23:30 on the last day of a month in Vietnam counts in that month); CSV has the same rows; starter and admin grants are not counted.
7. Another teacher → 404 on the order; student/parent → 403; simulate route → 404 outside dev/fake.
8. `credits:reconcile` OK; BE lint/tests, FE lint/build/regression green; screenshots under `teacher-ai-screenshots/credit-topup/`.

## Tickets (skeleton → backend → E2E)

- **F3-T1 Skeleton (FE, Antigravity):** top-up dialog with QR step and all states, history table, fake pay page, admin "Doanh thu" tab — all on mock data.
- **F3-T2 Backend (Grok):** migration, config, packs, provider port + Fake/MoMo/PayPal adapters, settlement, routes, sweep, admin summary/orders/CSV, dev simulate route, unit tests, `scripts/f3-topup-integration.mjs` (acceptance 1–4, 6, 7).
- **F3-T3 Wire + E2E (Claude):** FE on the real API, browser flow with the fake provider, screenshots, reconcile. Sandbox MoMo/PayPal runs only when the owner supplies sandbox keys and a public URL (Render) — not required to close F3.

## Review resolutions (normative; override the sections above)

Antigravity review (`review-antigravity.md`), all ten findings accepted after checking the code:

- **R-1 Raw body.** `src/main.ts` keeps `bodyParser: false` + `express.json`; add `verify: (req, _res, buf) => { if (req.originalUrl?.startsWith("/api/payments/")) (req as any).rawBody = buf; }`. A unit/integration test proves the PayPal and MoMo handlers receive the exact bytes.
- **R-2 Cancelled orders and event dedup.** Settlement transitions `PENDING | EXPIRED | CANCELLED → PAID` (money received is never swallowed). `0 rows` ⇒ re-read: `DUPLICATE` only if the order is already PAID, otherwise `IGNORED` with the observed status. The event insert uses `createMany({ skipDuplicates: true })` and checks the inserted count, so a duplicate never aborts the PostgreSQL transaction; on 0 inserted, read the stored event's outcome and return it.
- **R-3 PayPal capture and IDs.** Capture route: call PayPal; on `ORDER_ALREADY_CAPTURED` or any timeout/5xx, `GET /v2/checkout/orders/{id}` and settle from its completed capture. The capture path and the webhook share `providerEventId = "paypal-capture:" + captureId`, so whichever arrives second is `DUPLICATE`. Webhook mapping: `providerOrderId = resource.supplementary_data.related_ids.order_id`, `providerTxnId = resource.id` (capture id), amount from `resource.amount`. Only `PAYMENT.CAPTURE.COMPLETED` settles; `PAYMENT.CAPTURE.DENIED` ⇒ FAILED; every other event type ⇒ 200 `IGNORED`.
- **R-4 Signatures and dedup poisoning.** Unverified notifications are recorded with `providerEventId = "rejected:" + payloadSha256` (never the provider's id) and `verified = false`. MoMo IPN: verify `partnerCode` equals config, recompute HMAC-SHA256 over the documented IPN raw string `accessKey=…&amount=…&extraData=…&message=…&orderId=…&orderInfo=…&orderType=…&partnerCode=…&payType=…&requestId=…&responseTime=…&resultCode=…&transId=…` (alphabetical, as MoMo documents), compare with `crypto.timingSafeEqual`; `resultCode 0` ⇒ PAID, `9000` (authorized, not captured) ⇒ `IGNORED`, any other ⇒ FAILED. PayPal: require all five headers (`paypal-auth-algo`, `paypal-cert-url`, `paypal-transmission-id`, `paypal-transmission-sig`, `paypal-transmission-time`) and `verification_status === "SUCCESS"` from verify-webhook-signature.
- **R-5 Time zone.** Months use `(("paidAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh')`; `orders` / `orders.csv` filter `?month=YYYY-MM` as `paidAt >= YYYY-MM-01T00:00:00+07:00 AND < next month` (or `createdAt` for unpaid rows when `status` is not PAID). Test: paid 2026-11-30T16:30Z (23:30 VN) counts in November; 2026-11-30T17:30Z counts in December.
- **R-6 Fits the existing code.** Add `orderId`, `provider`, `priceVnd`, `credits`, `packId` to `AUDIT_FIELDS` (`src/common/audit.ts:23`); `deletionBlockers` counts `paymentOrders`; creating an order is refused with 409 `AI_CREDITS_DISABLED` when `AI_CREDITS_ENABLED=false` (packs route returns `enabled: false`); fake mode refused unless `APP_ENV` is development/test (explicit list, not "not production"); packs validated `1 ≤ credits ≤ MAX_CREDITS_PER_OPERATION (100000)` and `1 ≤ priceVnd ≤ 100000000`; add `qrcode` (exact version) to BE `package.json`; `docs/architecture/project-structure.md` import order gains `ai ← payments`.
- **R-7 Dev route and public endpoints.** Simulate route: `@Roles("TEACHER")`, order must be the caller's (404 otherwise), enabled only when `APP_ENV ∈ {development, test}` and `PAYMENT_MODE=fake`. Public payment routes are rate-limited per provider (`RequestRateLimiter`, 120/min) and the limiter key uses `req.ip`; `app.set("trust proxy", 1)` only when `TRUST_PROXY=true` (Render sets it), documented in `.env.example`.
- **R-8 Money and admin data.** `amountUsdCents = Math.floor((priceVnd * 100 + rate - 1) / rate)` on integers; the USD string is formatted from cents (`${Math.floor(c/100)}.${String(c%100).padStart(2,"0")}`) and PayPal's value is parsed back to cents by splitting on "." — never through floats. `summary.currentMonth` compares with the previous month (January ⇒ December of the previous year), `changePct = null` when the previous revenue is 0, and `needsReviewCount = AMOUNT_MISMATCH orders + UNMATCHED events` for the year. New `GET /admin/payments/events?outcome=UNMATCHED|MISMATCH|REJECTED_SIGNATURE&cursor=` (no payload, only ids, provider, outcome, time). CSV cells starting with `= + - @` (or tab/CR) are prefixed with `'`. `credits-reconcile.ts` adds: every `payment:` system posting has a PAID `PaymentOrder` whose `creditTransactionId` points back to it with the same credits, and every PAID order has exactly one such posting.
- **R-9 Tests added to acceptance.** Parallel creates at the 5-PENDING cap (only the allowed number succeed; cap checked under `lock(tx, "payment-orders:<teacherId>")`); capture vs webhook race (one grant); `ORDER_ALREADY_CAPTURED` recovery (adapter unit test); valid payment after CANCELLED grants; a forged notification reusing a real event id does not block the real one; raw body preserved; deletion blocker; CSV formula escape; month boundary (R-5).
- **R-10 UX.** QR step on phones (`pointer: coarse` or width < 768): primary button "Mở ứng dụng thanh toán" (payUrl) above the QR; polling also runs on `visibilitychange`/focus; after expiry a "Kiểm tra lại" button re-reads the order for ~2 minutes (late IPN); the dialog lists the teacher's PENDING orders with "Huỷ" when the cap is reached; fake pay page and PayPal return URL use `PAYMENT_WEB_BASE_URL` (defaults to `WEB_ORIGIN`) and send the teacher through login with a `next=` redirect if signed out; admin "Doanh thu" shows a "Cần xem lại" table from the events route.

## Verification (2026-12-11, isolated loopback Postgres, PAYMENT_MODE=fake)

- Who did what: Antigravity — spec review (10 findings, all applied as R-1..R-10) and the teacher half of the UI skeleton (then ran out of AI credits); a Claude subagent finished the admin "Doanh thu" tab; Grok (Cursor CLI, grok-4.7-medium) — backend module `payments` and the FE wiring; Claude — spec, review, fixes, E2E.
- Fixes during review: `qrcode` pinned to exact versions; a pending order re-sends its QR on GET (reopened dialogs had none); top-up button no longer wraps; integration suite parsed CSV as JSON and compared month revenue absolutely on a reused DB (both test fixes).
- Checks: BE lint, Vitest 1844 passed (37 skipped), layer check (4 pre-existing only), 13 new routes, `npm run test:f3` passed, `credits:reconcile` OK (incl. the new payment ↔ order check). FE lint, build, `test:regression` 173/173, credits bundle isolation passed. Browser E2E: 42 → 92 on a paid pack-50, mismatch adds nothing, a duplicate confirmation adds nothing (92 → 142 after the next paid order, not 192), phone QR with no horizontal scroll, CSV starts with the UTF-8 BOM. Screenshots: `teacher-ai-screenshots/credit-topup/`.
- Not run: live MoMo/PayPal sandbox (needs sandbox keys and a public URL for IPN/webhooks).
