import { jwtSecret } from "../../../common/jwt-secret";
import { createHmac, randomBytes } from "node:crypto";

export const PARENT_CONSENT_VERSION = "2026-10-v1";
/** Development copy pending Product/Legal release gate sign-off (C1 SPEC). */
export const PARENT_CONSENT_TITLE = "Điều khoản theo dõi tiến độ học tập của con";
export const PARENT_CONSENT_NOTE = "Bản nội dung phát triển (chưa thay thế văn bản pháp lý chính thức khi vận hành pilot).";
export const PARENT_CONSENT_CLAUSES = [
  "Phạm vi xem: phụ huynh chỉ xem được tiến độ tổng hợp, kết quả đạt/chưa đạt, thời gian hoạt động, số lần xin gợi ý theo mức (0–4), thông báo bài quá hạn và số liệu đồng hành của giáo viên.",
  "Không hiển thị: đáp án bài tập/kiểm tra, nội dung hội thoại gợi ý của Tutor, trạng thái mô phỏng lab thô và ghi chú nội bộ của giáo viên.",
  "Quyền riêng tư: dữ liệu chỉ hiển thị khi email đã xác minh, phụ huynh đã chấp thuận phiên bản này và liên kết do giáo viên phụ trách cấp còn hiệu lực.",
  "Rút lại chấp thuận: phụ huynh có thể rút lại chấp thuận hoặc hủy liên kết bất cứ lúc nào. Quyền xem sẽ dừng ngay lập tức và toàn bộ dữ liệu học tập của con vẫn được giữ nguyên.",
] as const;
/** Computed on use (not at import) so a missing JWT_SECRET fails loudly instead of hashing with a known key. */
export const parentConsentHash = () => createHmac("sha256", jwtSecret()).update("PARENT_CHILD_PROGRESS|2026-10-v1|vi").digest("hex");
export const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export function parentCode(): string {
  const bytes = randomBytes(13);
  let value = "";
  for (let i = 0; i < 20; i++) value += crockford[bytes[i % bytes.length] % crockford.length];
  return `NP-${value.slice(0, 5)}-${value.slice(5, 10)}-${value.slice(10, 15)}-${value.slice(15)}`;
}
export function parentCodeHash(code: string): string {
  return createHmac("sha256", jwtSecret()).update(code.toUpperCase()).digest("hex");
}
