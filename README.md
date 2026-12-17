# SafeSchool AI — Lá chắn Số Học đường (Phiên bản 2.0 Full-Stack MongoDB + RBAC + Local OCR)

Nền tảng web Full-Stack hỗ trợ **phát hiện sớm bắt nạt trực tuyến**, **Local OCR tiết kiệm Token AI**, **sơ cứu tâm lý 24/7 tức thì (0s)**, **chống trùng lặp thông minh** và **tư vấn học đường ẩn danh 2 chiều** dành cho học sinh THPT — phát triển bởi **Team Victer - DNT (Nguyễn Tiến Đức - Trường THPT Tôn Đức Thắng, xã Tà Lài, Thành phố Đồng Nai)**.

---

## Kiến trúc Nâng cấp Toàn diện

1. **Cơ sở dữ liệu MongoDB (Zero-Identity 100%):**
   - Sử dụng `mongoose` tương thích MongoDB Atlas & Render qua `MONGODB_URI` với 3 Collection:
     - `reports`: Lưu `tokenId` (`SH-XXXXXXXX`), nội dung văn bản, văn bản trích xuất từ OCR (`ocrText`), **3 cấp độ rủi ro (`1`, `2`, `3`)**, `imageHash` (SHA-256) + `imagePerceptualHash` (dHash 64-bit), `contentHash` + token shingles, trạng thái (`pending`, `in_progress`, `resolved`), cờ `urgentAlert` và timestamps. **Tuyệt đối không lưu IP, tên thật hay thông tin định danh học sinh.**
     - `messages`: Lưu lịch sử hội thoại ẩn danh gắn với `tokenId` (`STUDENT`, `AI`, `COUNSELOR`).
     - `users`: Lưu tài khoản quản trị & tư vấn viên (`username`, `passwordHash` bcryptjs, `fullName`, `role`: `SUPER_ADMIN` | `COUNSELOR`, `isActive`, `createdBy`, `lastLogin`).

2. **Tách biệt 2 Phân hệ Độc lập:**
   - **Student Portal (`/`, công khai, không cần đăng nhập):** Gửi báo cáo ẩn danh (tự động OCR + lọc trùng + AI phân loại 3 mức -> cấp Token ID), Tra cứu & Chat 2 chiều ẩn danh, Trợ lý AI Sơ cứu tâm lý 24/7 phản hồi tức thì ở `0s`.
   - **Admin / Counselor Portal (`/admin`, `/counselor`, bảo mật JWT HttpOnly Cookie + chống brute-force):**
     - Tự động seed tài khoản `SUPER_ADMIN` mặc định từ `DEFAULT_ADMIN_USER` / `DEFAULT_ADMIN_PASS`.
     - Phân quyền RBAC chặt chẽ giữa `SUPER_ADMIN` (quản lý tài khoản + điều phối) và `COUNSELOR` (chỉ tiếp nhận, xử lý và tư vấn ca báo cáo).

3. **Thang 3 Cấp độ Rủi ro & Real-time Alert:**
   - **Mức 1 – Thấp:** Cảnh báo & hướng dẫn, giải tỏa căng thẳng.
   - **Mức 2 – Trung bình:** Can thiệp tư vấn (body shaming, cô lập, bôi nhọ lặp lại), ưu tiên phản hồi 12–24h.
   - **Mức 3 – Khẩn cấp (Báo động đỏ):** Đe dọa bạo lực, tống tiền/ảnh nhạy cảm, nguy cơ tự hại -> kích hoạt **Real-time Alert SSE** (banner đỏ trên cùng Dashboard, viền/badge nhấp nháy, âm báo Web Audio).

4. **AI Local OCR, Chống trùng lặp & Xoay vòng API Key:**
   - **Local OCR (`tesseract.js` `vie+eng` + `sharp`):** Tiền xử lý ảnh (tự đảo nền Dark Mode, resize tối ưu, grayscale, tăng tương phản) -> chỉ gửi text trích xuất + mô tả lên Cloud AI, không tốn Token Vision.
   - **Deduplication:** `SHA-256` + `dHash` 64-bit cho ảnh; chuẩn hóa văn bản + `SHA-256` + `Jaccard / Cosine Similarity` cho nội dung.
   - **API Key Rotation Pool (`GEMINI_API_KEYS`):** Đọc danh sách key phân cách bởi `;`, tự loại bỏ ngoặc kép/khoảng trắng, luân phiên Round-Robin và tự động cooldown + xoay ngay sang key kế tiếp khi gặp lỗi `429` / `RESOURCE_EXHAUSTED` / `403` / quota.

5. **Giao diện Mobile-First & Light/Dark Mode:**
   - Thanh điều hướng dưới cùng trên điện thoại (`Bottom Navigation Bar`) với nút gọi khẩn cấp `SOS 111`.
   - Light / Dark Mode đồng bộ `localStorage`, bảng/thẻ RBAC responsive trên mọi kích thước màn hình.

---

## Cài đặt & Chạy Local

**Yêu cầu:** Node.js `>= 22.0.0` và MongoDB URI (MongoDB Atlas hoặc Local MongoDB).

```bash
npm install
cp .env.example .env
# Điền MONGODB_URI, JWT_SECRET, DEFAULT_ADMIN_USER, DEFAULT_ADMIN_PASS, GEMINI_API_KEYS vào .env
npm run build:css
npm run db:init
npm start
```

### Kiểm thử tự động

```bash
npm test
```

---

## Triển khai trên Render

1. Tạo **Web Service** trên [Render](https://render.com) trỏ tới repository GitHub:
   - **Build Command:** `npm install && npm run build:css`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/api/health`
2. Cấu hình đầy đủ **Environment Variables** (`MONGODB_URI`, `JWT_SECRET`, `DEFAULT_ADMIN_USER`, `DEFAULT_ADMIN_PASS`, `GEMINI_API_KEYS`, `GEMINI_MODEL`, `OCR_ENABLED`, `NODE_ENV=production`).
