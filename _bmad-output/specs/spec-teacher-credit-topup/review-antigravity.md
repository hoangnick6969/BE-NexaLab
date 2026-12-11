Dưới đây là kết quả rà soát `_bmad-output/specs/spec-teacher-credit-topup/SPEC.md` và `DECISIONS.md` đối chiếu với mã nguồn hiện tại:

1. **[Blocker] Mất `rawBody` do `bodyParser: false`**
   - **Vị trí:** `src/main.ts:20-23`, `SPEC.md:95,131`.
   - **Vấn đề:** `main.ts` tắt body parser mặc định và gắn `express.json({ limit: "3mb" })` không có `verify`, nên `req.rawBody` luôn là `undefined`. Xác thực chữ ký webhook PayPal và tính `payloadSha256` sẽ hỏng.
   - **Khắc phục:** Thêm callback `verify: (req, _res, buf) => { if (req.originalUrl?.startsWith("/api/payments/")) req.rawBody = buf; }` trong `express.json(...)` tại `src/main.ts:22`.

2. **[Blocker] Mất tiền sau khi bấm Hủy đơn và bẫy `P2002` làm hỏng transaction PostgreSQL**
   - **Vị trí:** `SPEC.md:107,111,127`, `spec-teacher-starter-credits/SPEC.md:59`.
   - **Vấn đề:** Mục `cancel` (L127) hứa thanh toán hợp lệ đến sau khi hủy vẫn được cộng tín dụng, nhưng bước 5 (L111) chỉ cập nhật `status IN (PENDING, EXPIRED)` và coi `0 rows` là `DUPLICATE` — làm nuốt tiền thật. Ngoài ra, nếu `PaymentEvent.create` (L107) trùng `providerEventId` bên trong `$transaction`, `P2002` sẽ làm transaction PostgreSQL rơi vào trạng thái aborted (`25P02`), không thể bắt lỗi và trả tiếp `DUPLICATE` như L107 mô tả.
   - **Khắc phục:** Cho phép bước 5 chuyển `status IN (PENDING, EXPIRED, CANCELLED) -> PAID`; tách trường hợp `0 rows`: chỉ trả `DUPLICATE` khi `order.status === "PAID"`. Dùng `createMany({ skipDuplicates: true })` hoặc bắt `P2002` ở vòng ngoài `$transaction` để đọc lại outcome đã lưu.

3. **[Blocker] Mất tiền khi PayPal capture thành công nhưng DB lỗi, và lệch ID webhook PayPal**
   - **Vị trí:** `SPEC.md:75,102,108,126`.
   - **Vấn đề:** Capture gọi mạng PayPal trước rồi mới ghi DB; nếu DB lỗi/timeout, lần gọi lại `capture` sẽ bị PayPal trả `ORDER_ALREADY_CAPTURED` và không cộng tín dụng. Đồng thời, `createPayment` lưu `providerOrderId` là PayPal Order ID, nhưng webhook `PAYMENT.CAPTURE.COMPLETED` đặt Capture ID ở `resource.id` còn Order ID nằm ở `resource.supplementary_data.related_ids.order_id` — đọc nhầm sẽ luôn ra `UNMATCHED`. Ngoài ra `capture()` không có webhook `event.id` nên cần quy ước `providerEventId` thống nhất với webhook để tránh ghi 2 event.
   - **Khắc phục:** Khi PayPal trả `ORDER_ALREADY_CAPTURED`, gọi `GET /v2/checkout/orders/{id}` lấy capture đã hoàn tất để settle. Spec phải chỉ rõ `providerOrderId = resource.supplementary_data.related_ids.order_id` và `providerTxnId = resource.id`.

4. **[Blocker] Kẻ xấu có thể đầu độc dedup bằng `REJECTED_SIGNATURE` và thiếu chi tiết chữ ký MoMo/PayPal**
   - **Vị trí:** `SPEC.md:75,80,101-102,132-133`.
   - **Vấn đề:** Lưu `PaymentEvent` có `@@unique([provider, providerEventId])` cho request chữ ký sai cho phép kẻ tấn công gửi trước `providerEventId` thật với chữ ký giả để chặn webhook thật về sau (`DUPLICATE`). MoMo IPN chưa quy định thứ tự trường canonical HMAC, kiểm tra `partnerCode`, `timingSafeEqual`, và xử lý `resultCode` trung gian (khác `0` không phải lúc nào cũng là `FAILED` vĩnh viễn). PayPal webhook chưa quy định đủ 5 header (`paypal-auth-algo`, `cert-url`, `transmission-id`, `transmission-sig`, `transmission-time`), kiểm tra `verification_status === "SUCCESS"`, và nhánh `IGNORED` cho các event ngoài `PAYMENT.CAPTURE.COMPLETED`.
   - **Khắc phục:** Với `verified = false`, dùng `providerEventId = "rejected:" + payloadSha256` (hoặc partial unique index `WHERE verified = true`). Ghi rõ chuỗi canonical MoMo IPN, dùng `timingSafeEqual`, và phân loại rõ event PayPal cần `IGNORED`.

5. **[Blocker] Sai lệch múi giờ `Asia/Ho_Chi_Minh` trong SQL doanh thu và bộ lọc tháng**
   - **Vị trí:** `SPEC.md:139-141`.
   - **Vấn đề:** Prisma lưu `DateTime` là `TIMESTAMP WITHOUT TIME ZONE` (UTC). Câu lệnh `paidAt AT TIME ZONE 'Asia/Ho_Chi_Minh'` trong PostgreSQL hiểu nhầm `paidAt` đang ở giờ VN rồi trừ đi 7 tiếng thay vì cộng 7 tiếng, làm lệch doanh thu cuối tháng. Endpoint `orders` và `orders.csv` (`?month=YYYY-MM`) cũng không nêu dùng múi giờ VN, gây lệch giữa bảng đơn và biểu đồ.
   - **Khắc phục:** Dùng `("paidAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh'` cho `summary`, và lọc `orders`/`orders.csv` theo `[YYYY-MM-01T00:00:00+07:00, nextMonth)`.

6. **[Major] Mâu thuẫn với code hiện hành**
   - **Vị trí:** `src/common/audit.ts:128-137,186`; `src/modules/users/application/admin-policy.ts:31-72`; `src/modules/ai/application/credits.service.ts:226`; `src/modules/ai/application/ai-config.ts:20,39`; `src/modules/ai/application/credits-contract.ts:5`; `package.json:124-145`; `docs/architecture/project-structure.md:62`.
   - **Vấn đề:** `auditDiff` lọc bỏ mọi key ngoài `AUDIT_FIELDS` nên `orderId`, `provider`, `priceVnd` ở `SPEC.md:112` sẽ bị xóa sạch. `deletionBlockers` chưa đếm `PaymentOrder`, nên xóa cứng GV có đơn chưa thanh toán sẽ lỗi FK. Spec không chặn nạp khi `AI_CREDITS_ENABLED=false`. `ai-config.ts` chỉ cấm `fake` ở `production`, không có check `pilot`/`staging` như `SPEC.md:30` viện dẫn. `PAYMENT_PACKS` chưa giới hạn `credits <= MAX_CREDITS_PER_OPERATION` (`100_000`). Thư viện `qrcode` chưa có trong `package.json`. `project-structure.md` chưa cập nhật thứ tự `ai` và `payments`.
   - **Khắc phục:** Bổ sung field vào `AUDIT_FIELDS`; thêm `paymentOrders` vào `deletionBlockers`; từ chối tạo đơn khi `!creditsConfig.enabled`; tự kiểm tra `pilot|staging|production` rõ ràng; thêm `qrcode` và giới hạn pack.

7. **[Major] Bảo mật route `simulate` và rate-limit webhook**
   - **Vị trí:** `SPEC.md:131,135-136`, `src/common/request-rate-limiter.ts:7-23`, `src/main.ts`.
   - **Vấn đề:** `POST /dev/payments/:orderId/simulate` không khai báo `@Roles("TEACHER")` và kiểm tra chủ sở hữu `order.teacherId === req.user.sub`, và đòi `APP_ENV` phải set (local dev thường bỏ trống `APP_ENV`, chỉ kiểm `!== "production"`). `RequestRateLimiter` dùng bộ nhớ cục bộ và `main.ts` chưa bật `trust proxy`, nên sau reverse proxy mọi IP đều dồn vào một bucket.
   - **Khắc phục:** Gắn `@Roles("TEACHER")` + kiểm ownership (404 nếu khác GV) cho `simulate`, điều kiện `NODE_ENV !== "production" && !["pilot","staging","production"].includes(APP_ENV ?? "") && PAYMENT_MODE === "fake"`. Cấu hình ngưỡng rate-limit theo provider/IP và lưu ý proxy header.

8. **[Major] Toán tiền tệ, giao tháng `currentMonth`, CSV injection và `UNMATCHED` admin**
   - **Vị trí:** `DECISIONS.md:23`, `SPEC.md:102,139,141,148`, `src/modules/ai/application/credits-reconcile.ts:59-66`.
   - **Vấn đề:** Cần viết rõ công thức nguyên `(priceVnd * 100 + rate - 1) / rate` và parse/format chuỗi cents không qua float. `summary` thiếu: xử lý tháng 1 (lấy tháng 12 năm trước), chia cho 0 ở `changePct`, và số `needsReviewCount` (`AMOUNT_MISMATCH + UNMATCHED`). Admin chưa có route xem `PaymentEvent` `UNMATCHED`, CSV chưa escape ký tự công thức (`=,+,-,@`), và `credits-reconcile.ts` cần thêm check đối soát `payment:` với `PaymentOrder`.
   - **Khắc phục:** Bổ sung vào contract JSON `summary`, thêm `GET /admin/payments/unmatched-events`, escape CSV formula, và thêm rule vào `credits-reconcile.ts`.

9. **[Major] Thiếu test case quan trọng**
   - **Vị trí:** `SPEC.md:151-160`.
   - **Vấn đề:** Thiếu test race condition: 2 request tạo đơn song song vượt giới hạn 5 `PENDING`; race `capture` vs PayPal webhook; `ORDER_ALREADY_CAPTURED`; thanh toán hợp lệ đến sau `CANCELLED`; `REJECTED_SIGNATURE` không khóa `providerEventId` thật; test `main.ts` giữ đúng `rawBody` qua Express; `deletionBlockers` và escape CSV.
   - **Khắc phục:** Thêm đủ các kịch bản trên vào Acceptance và `f3-topup-integration.mjs`, đồng thời dùng `lock(tx, "payment-orders:<teacherId>")` khi kiểm tra trần 5 đơn `PENDING`.

10. **[Minor] Khoảng trống UX quét QR trên điện thoại và trang Admin**
    - **Vị trí:** `SPEC.md:123-124,145,147-148`, `src/main.ts:29`.
    - **Vấn đề:** (a) Giáo viên quét QR Fake hoặc PayPal bằng điện thoại chưa đăng nhập sẽ bị chặn ở `/dev/pay/:orderId` hoặc `return_url` (`/credits?paypal=return`), và `localhost` trong `WEB_ORIGIN` không mở được từ điện thoại; (b) Mở web trực tiếp trên điện thoại không thể tự quét QR trên màn hình mình; (c) Dừng poll đúng lúc hết hạn làm lỡ IPN đến trễ vài giây; (d) Kẹt ở lỗi 5 đơn `PENDING` không có nút hủy đơn cũ trong dialog; (e) Admin thấy số lượng `UNMATCHED` nhưng không bấm xem được chi tiết.
    - **Khắc phục:** Cho mobile hiển thị nút chính "Mở ứng dụng thanh toán", lắng nghe `visibilitychange` để poll ngay, thêm nút "Kiểm tra lại" sau expiry, cho phép hủy đơn `PENDING` cũ ngay trong dialog, tách `PAYMENT_WEB_BASE_URL`, và thêm bảng sự kiện `UNMATCHED` cho Admin.

**Verdict:** Cần sửa 5 lỗi blocker (đặc biệt `rawBody`, race `CANCELLED`/`capture`/PayPal ID, `REJECTED_SIGNATURE` poisoning, và `AT TIME ZONE`) trước khi đóng băng spec để implement.
