import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { Db } from "../../../db/db";
import { expirePendingOrders } from "./payment-settlement";

const SWEEP_MS = 60_000;

/** Once a minute, PENDING orders past expiresAt become EXPIRED. A payment that arrives later is still granted. */
@Injectable()
export class PaymentSweep implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private readonly logger = new Logger(PaymentSweep.name);

  constructor(@Inject(Db) private db: Db) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.sweep(), SWEEP_MS).unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async sweep(now = new Date()) {
    try {
      await expirePendingOrders(this.db, now);
    } catch (error) {
      this.logger.warn(`sweep failed: ${(error as Error).name}`);
    }
  }
}
