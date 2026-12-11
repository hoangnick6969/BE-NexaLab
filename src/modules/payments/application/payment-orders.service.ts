import { BadRequestException, ConflictException, HttpException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { z } from "zod";
import { cursorWhere, page } from "../../../common/admin-api";
import { readIdempotencyKey, TX_LIMITS } from "../../../common/idempotency";
import { PAYMENT_CONFIG, PAYMENT_CREDITS_ENABLED, PROCESS_ENV, listedProviders, simulateAllowed, type PaymentConfig, type PaymentProviderName } from "../../../config/payments";
import { Db } from "../../../db/db";
import { lock } from "../../classes/application/class-common";
import { formatUsdFromCents, sha256, vndToUsdCents } from "./payment-money";
import type { HeaderMap, NormalizedPayment, PaymentProviderAdapter } from "./payment-provider";
import { PaymentCaptureError, PAYMENT_PROVIDERS, PAYMENT_QR } from "./payment-provider";
import { expirePendingOrders, recordRejectedPayment, settlePayment } from "./payment-settlement";

const createBody = z.object({ packId: z.string().trim().min(1).max(40), provider: z.enum(["MOMO", "PAYPAL", "FAKE"]) }).strict();
const simulateBody = z.object({ outcome: z.enum(["PAID", "FAILED", "MISMATCH", "DUPLICATE"]) }).strict();
const historyQuery = z.object({ cursor: z.string().optional() }).strict();

const notFound = () => new NotFoundException({ code: "PAYMENT_ORDER_NOT_FOUND", message: "Không tìm thấy đơn nạp" });
const reused = () => new ConflictException({ code: "IDEMPOTENCY_KEY_REUSED", message: "Khóa gửi lại đã được dùng cho nội dung khác" });

function view(order: any, qrDataUrl?: string) {
  return {
    id: order.id,
    packId: order.packId,
    credits: order.credits,
    priceVnd: order.priceVnd,
    provider: order.provider,
    status: order.status,
    currency: order.currency,
    amountMinor: order.amountMinor,
    rateVndPerUsd: order.rateVndPerUsd ?? null,
    expiresAt: order.expiresAt,
    paidAt: order.paidAt ?? null,
    payUrl: order.payUrl ?? null,
    ...(qrDataUrl ? { qrDataUrl } : {}),
    createdAt: order.createdAt,
  };
}

/**
 * Teacher top-up and the public notification handlers. Granting happens only in settlePayment.
 * The pending cap is checked under payment-orders:<teacherId> so two parallel creates cannot both pass it.
 */
@Injectable()
export class PaymentOrdersService {
  constructor(
    @Inject(Db) private db: Db,
    @Inject(PAYMENT_CONFIG) private config: PaymentConfig,
    @Inject(PAYMENT_CREDITS_ENABLED) private creditsEnabled: boolean,
    @Inject(PAYMENT_PROVIDERS) private providers: Map<PaymentProviderName, PaymentProviderAdapter>,
    @Inject(PAYMENT_QR) private qr: (text: string) => Promise<string>,
    @Inject(PROCESS_ENV) private env: NodeJS.ProcessEnv,
  ) {}

  packs() {
    return {
      enabled: this.creditsEnabled,
      mode: this.config.mode,
      providers: listedProviders(this.config),
      packs: this.config.packs.map((pack) => ({
        id: pack.id,
        credits: pack.credits,
        priceVnd: pack.priceVnd,
        usd: { amountCents: vndToUsdCents(pack.priceVnd, this.config.usdRateVnd), rateVndPerUsd: this.config.usdRateVnd },
      })),
    };
  }

  async create(req: any, body: unknown) {
    if (!this.creditsEnabled) throw new ConflictException({ code: "AI_CREDITS_DISABLED", message: "Tín dụng AI đang tắt" });
    const key = readIdempotencyKey(req);
    if (!key) throw new BadRequestException({ code: "IDEMPOTENCY_KEY_INVALID", message: "Cần header Idempotency-Key" });
    const input = createBody.parse(body);
    const pack = this.config.packs.find((item) => item.id === input.packId);
    if (!pack) throw new BadRequestException({ code: "PAYMENT_PACK_UNKNOWN", message: "Gói tín dụng không tồn tại" });
    if (!listedProviders(this.config).includes(input.provider))
      throw new BadRequestException({ code: "PAYMENT_PROVIDER_UNAVAILABLE", message: "Cổng thanh toán không khả dụng" });
    const adapter = this.providers.get(input.provider);
    if (!adapter) throw new BadRequestException({ code: "PAYMENT_PROVIDER_UNAVAILABLE", message: "Cổng thanh toán không khả dụng" });

    const teacherId = req.user.sub as string;
    const now = new Date();
    const paypal = input.provider === "PAYPAL";
    const amountMinor = paypal ? vndToUsdCents(pack.priceVnd, this.config.usdRateVnd) : pack.priceVnd;
    const created = await this.db.$transaction(async (tx: any) => {
      await lock(tx, `payment-orders:${teacherId}`);
      const existing = await tx.paymentOrder.findUnique({ where: { teacherId_idempotencyKey: { teacherId, idempotencyKey: key } } });
      if (existing) {
        if (existing.packId !== pack.id || existing.provider !== input.provider) throw reused();
        return { order: existing, replay: true as const };
      }
      const pending = await tx.paymentOrder.count({ where: { teacherId, status: "PENDING" } });
      if (pending >= 5) throw new ConflictException({ code: "PAYMENT_TOO_MANY_PENDING", message: "Bạn đang có 5 đơn chờ thanh toán. Hãy huỷ bớt hoặc đợi đơn hết hạn." });
      const order = await tx.paymentOrder.create({
        data: {
          teacherId,
          packId: pack.id,
          credits: pack.credits,
          priceVnd: pack.priceVnd,
          provider: input.provider,
          status: "PENDING",
          currency: paypal ? "USD" : "VND",
          amountMinor,
          rateVndPerUsd: paypal ? this.config.usdRateVnd : null,
          rateSource: paypal ? this.config.rateSource : null,
          rateFetchedAt: paypal ? now : null,
          expiresAt: new Date(now.getTime() + this.config.orderTtlMin * 60_000),
          idempotencyKey: key,
        },
      });
      return { order, replay: false as const };
    }, TX_LIMITS);
    if (created.replay) return view(created.order, created.order.payUrl ? await this.qr(created.order.payUrl) : undefined);

    const web = this.config.webBaseUrl.replace(/\/$/, "");
    let result;
    try {
      result = await adapter.createPayment({
        id: created.order.id,
        credits: pack.credits,
        priceVnd: pack.priceVnd,
        amountMinor,
        currency: paypal ? "USD" : "VND",
        usdValue: paypal ? formatUsdFromCents(amountMinor) : null,
        ipnUrl: `${this.config.publicBaseUrl.replace(/\/$/, "")}/api/payments/momo/ipn`,
        redirectUrl: `${web}/credits?order=${created.order.id}`,
        paypalReturnUrl: `${web}/credits?order=${created.order.id}&paypal=return`,
      });
    } catch {
      await this.db.paymentOrder.update({ where: { id: created.order.id }, data: { status: "FAILED", failureReason: "provider_create_failed" } });
      throw new HttpException({ code: "PAYMENT_PROVIDER_ERROR", message: "Không tạo được thanh toán" }, 502);
    }
    const order = await this.db.paymentOrder.update({
      where: { id: created.order.id },
      data: { providerOrderId: result.providerOrderId, payUrl: result.payUrl },
    });
    return view(order, await this.qr(result.qrContent));
  }

  async list(req: any, query: unknown) {
    const parsed = historyQuery.parse(query ?? {});
    const rows = await this.db.paymentOrder.findMany({
      where: { teacherId: req.user.sub, ...cursorWhere(parsed.cursor) },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 26,
    });
    const paged = page(rows, 25);
    return { items: paged.items.map((row) => view(row)), nextCursor: paged.nextCursor };
  }

  /** A still-payable order carries its QR again, so a teacher who reopens the dialog (or the page) can still scan it. */
  async get(req: any, id: string) {
    const order = await this.owned(req.user.sub, id);
    const payable = order.status === "PENDING" && order.payUrl && new Date(order.expiresAt).getTime() > Date.now();
    return view(order, payable ? await this.qr(order.payUrl as string) : undefined);
  }

  async cancel(req: any, id: string) {
    const order = await this.owned(req.user.sub, id);
    const updated = await this.db.paymentOrder.updateMany({ where: { id: order.id, teacherId: order.teacherId, status: "PENDING" }, data: { status: "CANCELLED" } });
    if (updated.count !== 1) throw new ConflictException({ code: "PAYMENT_NOT_PENDING", message: "Chỉ huỷ được đơn đang chờ thanh toán" });
    return view(await this.owned(req.user.sub, id));
  }

  async capture(req: any, id: string) {
    const order = await this.owned(req.user.sub, id);
    if (order.status === "PAID") return view(order);
    if (new Date(order.expiresAt).getTime() <= Date.now())
      throw new ConflictException({ code: "PAYMENT_QUOTE_EXPIRED", message: "Báo giá đã hết hạn. Hãy tạo đơn mới." });
    const adapter = this.providers.get("PAYPAL");
    if (order.provider !== "PAYPAL" || !order.providerOrderId || !adapter?.capture)
      throw new ConflictException({ code: "PAYMENT_NOT_APPROVED", message: "Đơn chưa được duyệt thanh toán" });
    let captured: { payment: NormalizedPayment; raw: Buffer };
    try {
      captured = await adapter.capture({ providerOrderId: order.providerOrderId });
    } catch (error) {
      if (error instanceof PaymentCaptureError && error.code === "PAYMENT_NOT_APPROVED")
        throw new ConflictException({ code: "PAYMENT_NOT_APPROVED", message: "Người mua chưa duyệt thanh toán" });
      throw new HttpException({ code: "PAYMENT_PROVIDER_ERROR", message: "Không đối soát được thanh toán" }, 502);
    }
    await settlePayment(this.db, { provider: "PAYPAL", payloadSha256: sha256(captured.raw), verified: true, payment: captured.payment });
    return view(await this.owned(req.user.sub, id));
  }

  async simulate(req: any, id: string, body: unknown) {
    if (!simulateAllowed(this.env, this.config.mode)) throw new NotFoundException();
    const order = await this.owned(req.user.sub, id);
    const outcome = simulateBody.parse(body).outcome;
    const adapter = this.providers.get("FAKE");
    if (!adapter?.buildSimulation) throw new NotFoundException();
    const raw = adapter.buildSimulation(order, outcome);
    const payment = await adapter.parseNotification(raw, {});
    if (!payment) throw new BadRequestException({ code: "PAYMENT_SIGNATURE_INVALID", message: "Chữ ký không hợp lệ" });
    const settled = await settlePayment(this.db, { provider: "FAKE", payloadSha256: sha256(raw), verified: true, payment });
    return { outcome: settled.outcome, order: view(await this.owned(req.user.sub, id)) };
  }

  async handleProvider(provider: PaymentProviderName, raw: Buffer | undefined, headers: HeaderMap) {
    const adapter = this.providers.get(provider);
    if (!Buffer.isBuffer(raw) || !adapter) {
      await recordRejectedPayment(this.db, provider, Buffer.isBuffer(raw) ? raw : Buffer.alloc(0));
      throw new BadRequestException({ code: "PAYMENT_SIGNATURE_INVALID", message: "Chữ ký không hợp lệ" });
    }
    const payment = await adapter.parseNotification(raw, headers);
    if (!payment) {
      await recordRejectedPayment(this.db, provider, raw);
      throw new BadRequestException({ code: "PAYMENT_SIGNATURE_INVALID", message: "Chữ ký không hợp lệ" });
    }
    return settlePayment(this.db, { provider, payloadSha256: sha256(raw), verified: true, payment });
  }

  expire(now = new Date()) {
    return expirePendingOrders(this.db, now);
  }

  private async owned(teacherId: string, id: string) {
    const order = await this.db.paymentOrder.findFirst({ where: { id, teacherId } });
    if (!order) throw notFound();
    return order;
  }
}
