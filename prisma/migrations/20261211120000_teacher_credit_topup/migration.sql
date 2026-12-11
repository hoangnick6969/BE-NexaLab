-- F3 teacher credit top-up. Expand-only: orders and notification events. No raw provider payload is stored.
CREATE TYPE "PaymentProvider" AS ENUM ('MOMO', 'PAYPAL', 'FAKE');
CREATE TYPE "PaymentOrderStatus" AS ENUM ('PENDING', 'PAID', 'EXPIRED', 'FAILED', 'CANCELLED', 'AMOUNT_MISMATCH');

CREATE TABLE "PaymentOrder" (
    "id" TEXT NOT NULL,
    "teacherId" TEXT NOT NULL,
    "packId" TEXT NOT NULL,
    "credits" INTEGER NOT NULL,
    "priceVnd" INTEGER NOT NULL,
    "provider" "PaymentProvider" NOT NULL,
    "status" "PaymentOrderStatus" NOT NULL DEFAULT 'PENDING',
    "currency" TEXT NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "rateVndPerUsd" INTEGER,
    "rateSource" TEXT,
    "rateFetchedAt" TIMESTAMP(3),
    "providerOrderId" TEXT,
    "providerTxnId" TEXT,
    "payUrl" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "paidAt" TIMESTAMP(3),
    "failureReason" TEXT,
    "creditTransactionId" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PaymentOrder_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "PaymentEvent" (
    "id" TEXT NOT NULL,
    "provider" "PaymentProvider" NOT NULL,
    "providerEventId" TEXT NOT NULL,
    "orderId" TEXT,
    "payloadSha256" TEXT NOT NULL,
    "verified" BOOLEAN NOT NULL,
    "outcome" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PaymentEvent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PaymentOrder_creditTransactionId_key" ON "PaymentOrder"("creditTransactionId");
CREATE UNIQUE INDEX "PaymentOrder_teacherId_idempotencyKey_key" ON "PaymentOrder"("teacherId", "idempotencyKey");
CREATE UNIQUE INDEX "PaymentOrder_provider_providerOrderId_key" ON "PaymentOrder"("provider", "providerOrderId");
CREATE INDEX "PaymentOrder_status_paidAt_idx" ON "PaymentOrder"("status", "paidAt");
CREATE INDEX "PaymentOrder_teacherId_createdAt_idx" ON "PaymentOrder"("teacherId", "createdAt");
CREATE UNIQUE INDEX "PaymentEvent_provider_providerEventId_key" ON "PaymentEvent"("provider", "providerEventId");

ALTER TABLE "PaymentOrder" ADD CONSTRAINT "PaymentOrder_teacherId_fkey" FOREIGN KEY ("teacherId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PaymentEvent" ADD CONSTRAINT "PaymentEvent_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "PaymentOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
