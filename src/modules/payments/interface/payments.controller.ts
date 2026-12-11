import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from "@nestjs/common";
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from "@nestjs/swagger";
import { RequestRateLimiter } from "../../../common/request-rate-limiter";
import { Public, Roles } from "../../../common/decorators";
import { PaymentOrdersService } from "../application/payment-orders.service";
import type { PaymentProviderName } from "../application/payment-provider";

/** F3 teacher credit top-up. Students and parents are rejected by the role guard (403). */
@ApiTags("Teacher AI")
@ApiBearerAuth()
@Controller()
export class PaymentsController {
  constructor(
    @Inject(PaymentOrdersService) private orders: PaymentOrdersService,
    @Inject(RequestRateLimiter) private limiter: RequestRateLimiter,
  ) {}

  @Roles("TEACHER")
  @Get("credit-packs")
  @ApiOperation({ summary: "Credit packs, the USD quote, and the providers available in this payment mode" })
  packs() {
    return this.orders.packs();
  }

  @Roles("TEACHER")
  @Post("me/credit-orders")
  @HttpCode(201)
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @ApiOperation({ summary: "Create a top-up order and its QR. Replay of the same key returns the same order." })
  create(@Req() req: any, @Body() body: unknown) {
    return this.orders.create(req, body);
  }

  @Roles("TEACHER")
  @Get("me/credit-orders")
  @ApiOperation({ summary: "This teacher's top-up orders, newest first" })
  list(@Req() req: any, @Query() query: unknown) {
    return this.orders.list(req, query);
  }

  @Roles("TEACHER")
  @Get("me/credit-orders/:id")
  @ApiOperation({ summary: "One top-up order (poll while PENDING)" })
  get(@Req() req: any, @Param("id") id: string) {
    return this.orders.get(req, id);
  }

  @Roles("TEACHER")
  @Post("me/credit-orders/:id/cancel")
  @HttpCode(200)
  @ApiOperation({ summary: "Cancel a PENDING order. A later verified payment is still granted." })
  cancel(@Req() req: any, @Param("id") id: string) {
    return this.orders.cancel(req, id);
  }

  @Roles("TEACHER")
  @Post("me/credit-orders/:id/capture")
  @HttpCode(200)
  @ApiOperation({ summary: "Capture a PayPal order after the buyer approves. Idempotent." })
  capture(@Req() req: any, @Param("id") id: string) {
    return this.orders.capture(req, id);
  }

  @Roles("TEACHER")
  @Post("dev/payments/:orderId/simulate")
  @HttpCode(200)
  @ApiOperation({ summary: "Dev/test fake gateway only: sign a notification and settle it. 404 otherwise." })
  simulate(@Req() req: any, @Param("orderId") id: string, @Body() body: unknown) {
    return this.orders.simulate(req, id, body);
  }

  @Public()
  @Post("payments/momo/ipn")
  @HttpCode(204)
  @ApiOperation({ summary: "MoMo IPN. Invalid signatures are 400; duplicates are 204 and grant nothing more." })
  async momo(@Req() req: any) {
    await this.notify("MOMO", req);
  }

  @Public()
  @Post("payments/paypal/webhook")
  @HttpCode(200)
  @ApiOperation({ summary: "PayPal webhook. Invalid signatures are 400; other event types are ignored." })
  paypal(@Req() req: any) {
    return this.notify("PAYPAL", req);
  }

  private notify(provider: PaymentProviderName, req: any) {
    this.limiter.rate(`payments:${provider}:${req.ip ?? "unknown"}`, 120);
    return this.orders.handleProvider(provider, req.rawBody, req.headers ?? {});
  }
}
