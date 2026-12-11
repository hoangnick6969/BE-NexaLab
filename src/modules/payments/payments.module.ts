import { Module } from "@nestjs/common";
import { parseAiCreditsConfig } from "../../config/ai-credits";
import { PAYMENT_CONFIG, PAYMENT_CREDITS_ENABLED, PROCESS_ENV, parsePaymentConfig, type PaymentConfig } from "../../config/payments";
import { PaymentAdminService } from "./application/payment-admin.service";
import { PaymentOrdersService } from "./application/payment-orders.service";
import { PaymentSweep } from "./application/payment-sweep";
import { PAYMENT_PROVIDERS, PAYMENT_QR, type PaymentProviderAdapter, type PaymentProviderName } from "./application/payment-provider";
import { FakePaymentProvider } from "./infrastructure/fake-provider";
import { MomoPaymentProvider } from "./infrastructure/momo-provider";
import { PayPalPaymentProvider } from "./infrastructure/paypal-provider";
import { paymentQrDataUrl } from "./infrastructure/qr";
import { AdminPaymentsController } from "./interface/admin-payments.controller";
import { PaymentsController } from "./interface/payments.controller";

function adaptersFor(config: PaymentConfig) {
  const map = new Map<PaymentProviderName, PaymentProviderAdapter>();
  if (config.mode === "fake") map.set("FAKE", new FakePaymentProvider(config));
  else {
    if (config.momo) map.set("MOMO", new MomoPaymentProvider(config.momo));
    if (config.paypal) map.set("PAYPAL", new PayPalPaymentProvider(config.paypal));
  }
  return map;
}

/**
 * F3 credit top-up. Sits above `ai` and posts grants through the ledger helpers; it does not import AI controllers.
 * Boot refuses PAYMENT_MODE=fake unless APP_ENV is development or test.
 */
@Module({
  controllers: [PaymentsController, AdminPaymentsController],
  providers: [
    { provide: PAYMENT_CONFIG, useFactory: () => parsePaymentConfig(process.env) },
    { provide: PAYMENT_CREDITS_ENABLED, useFactory: () => parseAiCreditsConfig(process.env).enabled },
    { provide: PROCESS_ENV, useFactory: () => process.env },
    { provide: PAYMENT_PROVIDERS, useFactory: (config: PaymentConfig) => adaptersFor(config), inject: [PAYMENT_CONFIG] },
    { provide: PAYMENT_QR, useValue: paymentQrDataUrl },
    PaymentOrdersService,
    PaymentAdminService,
    PaymentSweep,
  ],
})
export class PaymentsModule {}
