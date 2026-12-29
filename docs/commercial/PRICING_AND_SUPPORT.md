# Bảng giá, Hạn mức Kỹ thuật & Kênh Hỗ trợ (Đề xuất Thương mại)

Bảng giá dưới đây ánh xạ trực tiếp sang bảng `org_quotas` trong Cloudflare D1 để tự động giới hạn lượt gọi, dung lượng và hạn mức AI cho từng khách hàng.

| Gói dịch vụ | Giá đề xuất | Tài liệu tối đa | Dung lượng lưu trữ | Lượt gọi AI / ngày | Rate limit | Hỗ trợ & SLA |
| :--- | :--- | ---: | ---: | ---: | ---: | :--- |
| **Starter** | 790.000 đ / tháng | 500 | 50 MB | 200 | 60 req/phút | Email / Ticket (phản hồi < 24h) |
| **Growth** | 2.490.000 đ / tháng | 5.000 | 1 GB | 2.000 | 180 req/phút | Email + Zalo OA / Slack (< 4h) |
| **Enterprise** | Liên hệ | Tùy chỉnh | R2 riêng | Tùy chỉnh | Tùy chỉnh | Dedicated SLA 99.9%, DPA riêng |

## Lộ trình thanh toán & hóa đơn điện tử cần hoàn thiện trước ngày mở bán
1. **Cổng thanh toán:** Tích hợp Stripe (khách quốc tế) và VietQR / PayOS / VNPay (khách doanh nghiệp Việt Nam) cập nhật tự động bảng `org_quotas` qua webhook thanh toán đã xác thực chữ ký.
2. **Hóa đơn điện tử GTGT:** Kết nối MISA meInvoice / VNPT Invoice / Viettel S-Invoice để tự động phát hành hóa đơn VAT khi giao dịch thành công.
3. **Kênh hỗ trợ:** Thiết lập hộp thư `support@<domain>`, trang trạng thái hệ thống (Status Page) và quy trình xử lý sự cố 24/7 cho gói Enterprise.
