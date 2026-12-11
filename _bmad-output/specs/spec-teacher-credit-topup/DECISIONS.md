---
id: DECISIONS-teacher-credit-topup
status: decisions recorded (2026-12-07); full SPEC to be written when F3 starts (after F1)
feature: F3 of the order F2 (starter credits, done) → F1 (TAI-08 prompt workspace) → F3 (credit top-up)
---

# F3 — Teacher credit top-up: owner decisions

## Decided

| Topic | Decision (owner, 2026-11-25 … 2026-12-07) |
|---|---|
| Scope | UAT demo only: sandbox providers, no real money. Credit packs, receiving account and VAT invoice use demo values. |
| Providers | **MoMo** (QR, VND) **+ PayPal** (USD). ZaloPay and VNPay were researched and not chosen. |
| PayPal currency | PayPal does not accept VND (its 24 currency codes exclude VND: https://developer.paypal.com/reference/currency-codes/). Price stays in VND; the PayPal order is charged in USD converted with a **rate locked on the order**. |
| Credit grant | Automatic on a verified provider confirmation, through the ledger as a system `GRANT` with `systemKey = payment:<provider>:<orderId>` (unique, from F2), so a duplicate webhook can never grant twice. History origin `PAYMENT`. |
| Revenue | Admin page shows money earned per month from **paid orders** (VND amounts, `paidAt` in Asia/Ho_Chi_Minh), never from credit grants (those include starter gifts and admin grants). |
| Admin manual grant | Done separately (2026-12-07): "Cấp tín dụng" button on teacher rows in admin Users. |

## PayPal conversion rule (must hold for every PayPal order)

1. At order creation, store once and never change: `priceVnd`, `rateVndPerUsd`, `rateSource`, `rateFetchedAt`, `amountUsdCents`, `quoteExpiresAt = createdAt + 15 min`.
2. `amountUsdCents = ceil(priceVnd × 100 / rateVndPerUsd)` in integer arithmetic (no floats); sent to PayPal as a 2-decimal string with `custom_id = orderId`.
3. UAT uses a fixed configured rate (`PAYMENT_USD_RATE_VND`, `rateSource = "fixed-demo"`) so amounts are deterministic and testable; a live FX source can replace it later behind the same field.
4. An expired quote cannot be captured: the teacher gets a new order with a fresh quote.
5. On the PayPal webhook (`PAYMENT.CAPTURE.COMPLETED`, signature verified): grant only if `currency_code == "USD"` **and** the captured value equals `amountUsdCents` exactly; otherwise mark the order `AMOUNT_MISMATCH` for admin review and grant nothing.
6. Credits granted always come from the VND pack, never recomputed from USD.

## Still open (decide when F3 starts)

- MoMo/PayPal sandbox credentials: shared public demo keys vs own sandbox accounts (to be tried first).
- Webhook reachability: Render (public) vs a tunnel when running locally; a fake provider covers E2E without network either way.
- Demo credit packs and VND prices (proposal: 50 / 150 / 500 credits).
