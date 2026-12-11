import { Controller, Get, Inject, Query, Res } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Roles } from "../../../common/decorators";
import { PaymentAdminService } from "../application/payment-admin.service";

/** F3 admin revenue. Figures are paid orders, not credit grants. */
@ApiTags("Admin")
@ApiBearerAuth()
@Roles("ADMIN")
@Controller("admin/payments")
export class AdminPaymentsController {
  constructor(@Inject(PaymentAdminService) private admin: PaymentAdminService) {}

  @Get("summary")
  @ApiOperation({ summary: "Monthly revenue in Asia/Ho_Chi_Minh, plus orders that need review" })
  summary(@Query() query: unknown) {
    return this.admin.summary(query);
  }

  @Get("orders.csv")
  @ApiOperation({ summary: "CSV of the same order filter (UTF-8 BOM, formula cells escaped)" })
  async csv(@Query() query: unknown, @Res({ passthrough: true }) res: any) {
    const csv = await this.admin.csv(query);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=\"doanh-thu.csv\"");
    res.setHeader("Cache-Control", "no-store");
    return csv;
  }

  @Get("orders")
  @ApiOperation({ summary: "Paid and unpaid orders for one Vietnam month, with filters" })
  orders(@Query() query: unknown) {
    return this.admin.orders(query);
  }

  @Get("events")
  @ApiOperation({ summary: "Provider events that need review. No payload is returned." })
  events(@Query() query: unknown) {
    return this.admin.events(query);
  }
}
