# Checklist Thương mại hóa — Các đầu việc cần chủ dự án tự thực hiện

Các hạng mục kỹ thuật (bảo mật, auth, phân quyền, webhook SSRF, trùng hóa đơn, khóa duyệt, Workers AI, Vectorize, quota, CI, script backup) đã được triển khai trong codebase. Dưới đây là các hạng mục cần hành động pháp lý / tài khoản / tài chính trực tiếp từ bạn trước khi thu tiền khách hàng:

1. **Kích hoạt dịch vụ đăng nhập (Supabase Auth hoặc Clerk)**
   - Tạo project Supabase Auth riêng cho VeriDoc AI (không dùng chung dự án khác).
   - Đặt secret trên Cloudflare Worker:
     ```bash
     npx wrangler secret put SUPABASE_URL
     npx wrangler secret put SUPABASE_ANON_KEY
     # Hoặc nếu dùng OIDC/Clerk:
     npx wrangler secret put AUTH_JWKS_URL
     npx wrangler secret put AUTH_ISSUER
     ```
2. **Kích hoạt Cloudflare R2 (khuyến nghị cho file PDF > 1.5 MB)**
   - Bật R2 trên Cloudflare Dashboard → tạo bucket `veridoc-ai-files` → bỏ comment binding `FILES_BUCKET` trong `wrangler.jsonc` (code trong `worker/index.mjs` đã hỗ trợ sẵn `env.FILES_BUCKET`).
3. **Thu thập bộ 100+ hóa đơn thực tế đã ẩn thông tin nhạy cảm**
   - Code đã có sẵn 100 hóa đơn tổng hợp ẩn danh (`eval/dataset_100_anonymized.json`) và cổng kiểm định ngưỡng (`eval/thresholds.json`).
   - Trước khi bán, hãy bổ sung thêm hóa đơn scan / ảnh chụp thực tế (đã che tên cá nhân, số tài khoản, địa chỉ) và chạy `npm run eval` với Workers AI thật.
4. **Tên miền & Nhãn hiệu**
   - Mua tên miền riêng (gắn Custom Domain vào Cloudflare Worker) và tra cứu nhãn hiệu `VeriDoc AI` tại Cục Sở hữu trí tuệ (NOIP) / WIPO.
5. **Pháp lý & Nghị định 13/2023/NĐ-CP**
   - Nhờ luật sư rà soát `docs/legal/TERMS_OF_SERVICE_DRAFT.md` và `docs/legal/PRIVACY_POLICY_PDPD_DRAFT.md`, lập hồ sơ chuyển dữ liệu ra nước ngoài.
6. **Thanh toán, Hóa đơn & Cảnh báo**
   - Tích hợp cổng thanh toán + xuất hóa đơn GTGT và đặt `npx wrangler secret put ALERT_WEBHOOK_URL` (Slack/Discord/PagerDuty) để nhận cảnh báo lỗi 5xx / webhook lỗi.
