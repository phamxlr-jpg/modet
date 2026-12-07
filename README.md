# Triết học Mác - Lênin • 370 Câu Trắc Nghiệm (Web Server Đồng Bộ Đa Thiết Bị)

Ứng dụng web máy chủ được chuyển đổi từ file HTML tĩnh, hỗ trợ:
- **Đồng bộ thời gian thực (SSE)**: Khi Admin hoặc tài khoản được cấp quyền sửa đáp án trên điện thoại/máy tính, mọi người xem đang mở web sẽ thấy đáp án cập nhật ngay lập tức mà không cần tải lại trang.
- **Phân quyền 3 cấp**:
  - **Người xem (Khách)**: Mở link là học, xem câu lỗi và thi thử ngay (không cần đăng nhập). Tiến độ thi thử và màu giao diện lưu riêng trên từng máy. Không thể chỉnh sửa đáp án chung.
  - **Biên tập viên (Editor - tài khoản do Admin cấp)**: Đăng nhập để sửa nội dung/đáp án/trạng thái lỗi của 370 câu và đồng bộ cho toàn bộ người xem.
  - **Quản trị viên (Admin)**: Toàn quyền sửa đáp án + **Cấp tài khoản mới, khóa/mở khóa, đặt lại mật khẩu, xóa tài khoản, xem lịch sử chỉnh sửa** ngay trên giao diện web (cả điện thoại lẫn máy tính).
- **Lưu trữ bền vững**: Tự động lưu file JSON cục bộ (`data/store.json`) khi chạy trên máy/VPS, hoặc tự động chuyển sang **PostgreSQL** khi có biến môi trường `DATABASE_URL` (phù hợp đưa lên Render/Neon/Supabase miễn phí không mất dữ liệu).

---

## 1. Chạy thử ngay trên máy tính & điện thoại cùng Wi-Fi

```bash
npm install
npm start
```

Sau khi chạy, terminal sẽ in ra địa chỉ:
- Trên máy tính: `http://localhost:3000`
- Trên điện thoại (cùng Wi-Fi): `http://<IP-LAN-của-máy>:3000`

### Tài khoản Admin mặc định lần đầu
- **Tên đăng nhập**: `admin`
- **Mật khẩu**: `admin123` (hoặc giá trị bạn đặt trong biến môi trường `ADMIN_PASSWORD`)

> Bấm **Đăng nhập** trên góc phải màn hình, sau đó vào **Đổi mật khẩu** ngay và bấm **Quản trị** để cấp thêm tài khoản cho cộng tác viên.

---

## 2. Cách đưa lên Internet để mọi người truy cập bằng 4G/Wi-Fi

### Cách A: Đưa lên Internet miễn phí & lâu dài (Render + Neon PostgreSQL)
1. Tạo 1 database PostgreSQL miễn phí tại [neon.tech](https://neon.tech) (hoặc [supabase.com](https://supabase.com)) và lấy chuỗi kết nối `DATABASE_URL`.
2. Đẩy thư mục dự án này lên một kho GitHub (private hoặc public đều được).
3. Vào [render.com](https://render.com) → **New +** → **Web Service** → chọn repo GitHub vừa tạo.
   - **Build Command**: `npm install --omit=dev`
   - **Start Command**: `npm start`
   - Thêm các biến môi trường (**Environment Variables**):
     - `DATABASE_URL` = chuỗi PostgreSQL từ Neon/Supabase
     - `ADMIN_USERNAME` = `admin`
     - `ADMIN_PASSWORD` = *(mật khẩu mạnh bạn tự đặt)*
     - `TRUST_PROXY` = `true`
4. Bấm **Deploy**. Render sẽ cấp đường link HTTPS dạng `https://ten-app.onrender.com` để gửi cho mọi người mở trên điện thoại và máy tính.

### Cách B: Mở link Internet ngay lập tức từ máy tính cá nhân (Cloudflare Tunnel)
Nếu chỉ cần mở link nhanh trong buổi ôn thi mà không cần deploy:
1. Chạy máy chủ ở terminal 1: `npm start`
2. Chạy lệnh tạo link HTTPS công khai ở terminal 2:
   ```bash
   npx cloudflared tunnel --url http://localhost:3000
   ```
   Copy link `https://...trycloudflare.com` gửi cho mọi người dùng ngay.

### Cách C: Triển khai trên VPS / Railway / Fly.io bằng Docker
```bash
docker build -t triet-hoc-sync .
docker run -d -p 3000:3000 \
  -e ADMIN_USERNAME=admin \
  -e ADMIN_PASSWORD="MatKhauManh@2026" \
  -v $(pwd)/data:/app/data \
  triet-hoc-sync
```
