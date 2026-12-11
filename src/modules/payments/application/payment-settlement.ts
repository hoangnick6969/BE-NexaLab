import { audit } from "../../../common/audit";
import { lock } from "../../classes/application/class-common";
import { getAccount, post, teacherAccounts } from "../../ai/application/credits-ledger";
import type { NormalizedPayment, PaymentProviderName } from "./payment-provider";
import { sha256 } from "./payment-money";

const OPEN = ["PENDING", "EXPIRED", "CANCELLED"] as const;

export type SettleInput = {
  provider: PaymentProviderName;
  payloadSha256: string;
  verified: boolean;
  payment: NormalizedPayment;
};

/**
 * One provider notification becomes at most one GRANT.
 * The event row is inserted with skipDuplicates so a replay cannot abort the Postgres transaction (25P02).
 * A signature failure is NOT inserted under the provider's event id: that would let a forged call block the real one.
 */
export async function recordRejectedPayment(db: any, provider: PaymentProviderName, raw: Buffer) {
  const payloadSha256 = sha256(raw);
  await db.paymentEvent.createMany({
    data: [{ provider, providerEventId: `rejected:${payloadSha256}`, payloadSha256, verified: false, outcome: "REJECTED_SIGNATURE" }],
    skipDuplicates: true,
  });
  return { outcome: "REJECTED_SIGNATURE" as const };
}

export async function settlePayment(db: any, input: SettleInput): Promise<{ outcome: string }> {
  return db.$transaction(async (tx: any) => {
    const inserted = await tx.paymentEvent.createMany({
      data: [{
        provider: input.provider,
        providerEventId: input.payment.providerEventId,
        payloadSha256: input.payloadSha256,
        verified: input.verified,
        outcome: "RECEIVED",
      }],
      skipDuplicates: true,
    });
    const event = await tx.paymentEvent.findFirst({ where: { provider: input.provider, providerEventId: input.payment.providerEventId } });
    if (!event) throw new Error("payment event was not stored");
    // A repeat of the grant tells the caller DUPLICATE. Any other stored outcome (MISMATCH, FAILED, …) is returned as recorded.
    if (inserted.count === 0) return { outcome: event.outcome === "GRANTED" ? "DUPLICATE" : (event.outcome as string) };

    const finish = async (outcome: string, orderId?: string | null) => {
      await tx.paymentEvent.update({ where: { id: event.id }, data: { outcome, orderId: orderId ?? null } });
      return { outcome };
    };

    if (input.payment.disposition === "IGNORE") return finish("IGNORED");

    const order = input.payment.providerOrderId
      ? await tx.paymentOrder.findFirst({ where: { provider: input.provider, providerOrderId: input.payment.providerOrderId } })
      : null;
    if (!order) return finish("UNMATCHED");

    if (input.payment.status === "FAILED") {
      await tx.paymentOrder.updateMany({
        where: { id: order.id, status: { in: ["PENDING", "EXPIRED"] } },
        data: { status: "FAILED", failureReason: "provider" },
      });
      return finish("FAILED", order.id);
    }

    if (input.payment.currency !== order.currency || input.payment.amountMinor !== order.amountMinor) {
      await tx.paymentOrder.updateMany({
        where: { id: order.id, status: { in: [...OPEN] } },
        data: { status: "AMOUNT_MISMATCH", failureReason: "amount" },
      });
      return finish("MISMATCH", order.id);
    }

    const paid = await tx.paymentOrder.updateMany({
      where: { id: order.id, status: { in: [...OPEN] } },
      data: { status: "PAID", paidAt: new Date(), providerTxnId: input.payment.providerTxnId, failureReason: null },
    });
    if (paid.count === 0) {
      const fresh = await tx.paymentOrder.findFirst({ where: { id: order.id } });
      return finish(fresh?.status === "PAID" ? "DUPLICATE" : "IGNORED", order.id);
    }

    await lock(tx, `ai-credits:${order.teacherId}`);
    const issuance = await getAccount(tx, "SYSTEM_ISSUANCE", null);
    const { available } = await teacherAccounts(tx, order.teacherId);
    const posted = await post(tx, {
      kind: "GRANT",
      actorId: null,
      systemKey: `payment:${input.provider.toLowerCase()}:${order.id}`,
      reason: `Nạp tín dụng: gói ${order.credits}`,
      entries: [
        { account: issuance, amount: -order.credits },
        { account: available, amount: order.credits },
      ],
    });
    await tx.paymentOrder.update({ where: { id: order.id }, data: { creditTransactionId: posted.id } });
    await audit(tx, {
      actor: null,
      action: "payments.order_paid",
      targetType: "PaymentOrder",
      targetId: order.id,
      after: { orderId: order.id, provider: input.provider, credits: order.credits, priceVnd: order.priceVnd, packId: order.packId },
    });
    return finish("GRANTED", order.id);
  });
}

/** Marks PENDING orders past expiresAt as EXPIRED. No ledger effect; a later verified payment is still granted. */
export async function expirePendingOrders(db: any, now = new Date()) {
  return db.paymentOrder.updateMany({ where: { status: "PENDING", expiresAt: { lt: now } }, data: { status: "EXPIRED" } });
}
