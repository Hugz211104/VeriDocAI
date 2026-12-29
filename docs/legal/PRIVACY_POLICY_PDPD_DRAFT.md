# Chính sách Bảo vệ Dữ liệu Cá nhân — Nghị định 13/2023/NĐ-CP (BẢN NHÁP — CẦN LUẬT SƯ RÀ SOÁT)

> **Cảnh báo pháp lý:** Đây là bản nháp kỹ thuật bám sát khung Nghị định 13/2023/NĐ-CP về bảo vệ dữ liệu cá nhân (PDPD) tại Việt Nam. **Bắt buộc** có luật sư rà soát và nộp hồ sơ Đánh giá tác động xử lý dữ liệu cá nhân / Chuyển dữ liệu ra nước ngoài (khi dùng hạ tầng Cloudflare/Supabase toàn cầu) trước khi mở bán chính thức.

## 1. Vai trò xử lý dữ liệu
- **Bên Kiểm soát dữ liệu cá nhân:** Doanh nghiệp khách hàng tải tài liệu lên VeriDoc AI.
- **Bên Xử lý dữ liệu cá nhân:** Đơn vị vận hành VeriDoc AI theo thỏa thuận xử lý dữ liệu (DPA).

## 2. Loại dữ liệu thu thập
- Thông tin tài khoản đăng nhập do nhà cung cấp xác thực bên thứ ba quản lý (Supabase Auth / OIDC): email, mã định danh người dùng (`user_id`), vai trò thành viên tổ chức.
- Nội dung tài liệu khách hàng tải lên (có thể chứa tên cá nhân, mã số thuế, thông tin liên hệ trên hóa đơn/hợp đồng).
- Nhật ký kiểm toán (`audit_logs`): hành động phê duyệt, mở khóa, xóa tài liệu.

## 3. Lưu trữ, Mã hóa & Chuyển dữ liệu xuyên biên giới
- Kết nối truyền tải mã hóa TLS 1.3; webhook ký bằng HMAC-SHA256.
- Dữ liệu lưu trên hạ tầng đám mây Cloudflare (D1 / R2 / Vectorize / Workers AI) và nhà cung cấp xác thực (Supabase). Cần hoàn tất hồ sơ đánh giá tác động chuyển dữ liệu cá nhân ra nước ngoài theo Điều 25 Nghị định 13/2023/NĐ-CP.

## 4. Quyền của chủ thể dữ liệu & Lưu giữ dữ liệu
- Xóa tài liệu trên VeriDoc AI sẽ xóa dây chuyền toàn bộ trang tài liệu, file gốc, vector tìm kiếm, phản hồi đánh giá (`eval_feedback`) và lịch sử webhook (`webhook_deliveries`) liên quan.
- *(Cần bổ sung thời hạn lưu trữ backup, đầu mối DPO và quy trình thông báo sự cố rò rỉ trong vòng 72 giờ.)*
