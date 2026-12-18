# SafeSchool AI — Lá chắn Số Học đường (Rust Native Core + Zero-Knowledge Anonymity & Admin Governance)

Nền tảng web Full-Stack hỗ trợ **phát hiện sớm bắt nạt trực tuyến**, **kiểm định chất lượng & xóa siêu dữ liệu ảnh bằng Rust N-API**, **mã tra cứu ẩn danh Zero-Knowledge 100-bit + mã hóa AES-256-GCM tại DB**, **Local OCR tiết kiệm Token AI**, **sơ cứu tâm lý 24/7 tức thì (0s)**, **tường lửa chống Prompt Injection 3 lớp** và **quản trị ca tư vấn học đường RBAC + Audit Log bất biến** dành cho học sinh THPT — phát triển bởi **Team Victer - DNT (Nguyễn Tiến Đức - Trường THPT Tôn Đức Thắng, xã Tà Lài, Thành phố Đồng Nai)**.

---

## Kiến trúc Bảo mật, Ẩn danh & Quản trị Toàn diện

### 1. Rust Native Core (`native_core/` + `src/services/nativeCore.js`)
Module N-API viết bằng Rust (`napi` v2, `image` v0.25, `getrandom` v0.2, `sha2`, `hex`) biên dịch thành `native_core/safeschool_native.node`, chạy bất đồng bộ với **Concurrency Semaphore** (`NATIVE_CONCURRENCY_LIMIT`, mặc định `2`) và fallback an toàn sang Node/Sharp:
- **Magic Bytes & Decompression Bomb Gate:** Chỉ chấp nhận ảnh thật JPEG (`FF D8 FF`), PNG (`89 50 4E 47 0D 0A 1A 0A`) và WebP (`RIFF....WEBP`); kiểm tra kích thước header (`ImageReader::into_dimensions`) trước decode (tối đa `4096×4096` / `16.77 MP`), chặn ảnh đổi đuôi giả mạo (`INVALID_IMAGE_MAGIC`), ảnh vượt ngưỡng (`IMAGE_BOMB_REJECTED`) và ảnh hỏng (`CORRUPTED_IMAGE`).
- **Image Quality Gate:** Chặn ảnh quá nhỏ `< 24×24`, ảnh tối đen/trắng xóa/phẳng (`IMAGE_BLANK_OR_DARK`), ảnh mờ theo Laplacian Variance & Edge P95 (`IMAGE_TOO_BLURRY`) và nhiễu tĩnh ngẫu nhiên (`IMAGE_NOISE_GARBAGE`) với **0 Cloud AI calls**.
- **Local AI/Edited Forensics & EXIF Metadata Stripping:**
  - Phân tích metadata (`tEXt`/`iTXt`/`zTXt`, EXIF/XMP/C2PA), xấp xỉ ELA Q=90 và độ đồng nhất nhiễu 4×4 để tính `authenticityScore` (0–100) & `suspectedAiOrEdited` (không tự xóa bằng chứng).
  - Ngay sau bước forensics & OCR, `strip_image_metadata_native` (Rust `AsyncTask`) giữ đúng hướng xoay EXIF rồi tái mã hóa ảnh hoàn toàn mới chứa **0% EXIF, GPS, Make/Model, XMP, IPTC, `tEXt`/`iTXt`/`zTXt` hay thumbnail ẩn** trước khi mã hóa lưu trữ.
- **100-bit OS CSPRNG Token & Hashing:** `generate_secure_token_native` sử dụng `getrandom` với rejection sampling đồng đều (không modulo bias) tạo mã Crockford-safe Base32 (`23456789ABCDEFGHJKMNPQRSTUVWXYZ`, loại bỏ `0, O, 1, I, L`); hỗ trợ `SHA-256`, `dHash`, `pHash` DCT 64-bit, `SimHash` 64-bit và đảo nền Dark Mode OCR thông minh.

### 2. Kiến trúc Ẩn danh Zero-Knowledge & Mã hóa AES-256-GCM (`src/services/cryptoVault.js`)
- **Tách biệt hoàn toàn Mã Học sinh (`tokenId`) & Mã Hồ sơ Quản trị (`caseCode`):**
  - Học sinh nhận mã `SS-XXXX-XXXX-XXXX-XXXX-XXXX` (20 ký tự ngẫu nhiên ~100-bit entropy) **DUY NHẤT 1 LẦN** khi gửi báo cáo (kèm nút tải phiếu `.TXT` và thẻ `.PNG` có **QR Code offline** tạo bởi `public/qr-offline.js`).
  - Database chỉ lưu `tokenHash = HMAC-SHA256(TOKEN_PEPPER, canonicalToken)` (64-hex) và `caseCode` (`CASE-YYYY-XXXXXX`). **Tuyệt đối không lưu `tokenId` gốc trong DB** và không hiển thị `tokenId` trên giao diện/API Quản trị viên.
- **Mã hóa đầu-cuối tại Database (Encryption at Rest):** Toàn bộ nội dung nhạy cảm (`textContent`, `ocrText`, `studentNote`, `evidenceImage`, `evidenceExcerpt`, `detectedSignals`, `legalPsychImpact`, `psychologicalFirstAid`, `actionableSteps`, `messages[].content`, `internalNotes[].content`) được mã hóa **AES-256-GCM** (`enc:v1:<iv>:<tag>:<ct>`) bằng `DATA_ENCRYPTION_KEY` kèm AAD `caseCode` trước khi ghi vào MongoDB/Memory DB; `contentTokens` chống trùng lặp dùng blind index HMAC.
- **Mã PIN 4–6 số & Chống dò mã:** Học sinh có thể đặt PIN tùy chọn (`bcryptjs`); tra cứu qua `POST /api/student/lookup` và nhắn tin qua `POST /api/student/messages` (tránh lộ mã trên URL GET), sử dụng so sánh constant-time (`timingSafeEqualHex`), trễ giả lập ~120ms khi sai và khóa tạm `429` (`Retry-After`) sau 5 lần sai/15 phút.
- **Zero-Log HTTP & Client Panic Button:** Toàn bộ route học sinh gắn `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `Permissions-Policy: geolocation=(), camera=(), microphone=()`, không `Set-Cookie`, không lưu `localStorage` lịch sử mã, và tích hợp nút **Thoát nhanh (Panic)** + phím tắt `Esc × 2` (trong 600ms) xóa sạch dữ liệu tạm trên trình duyệt và chuyển hướng ngay tới `https://www.google.com`.

### 3. Multi-Layer Anti-Spam & Phòng thủ Prompt Injection 3 Lớp (`localGuard.js`, `lruCache.js`, `promptDefense.js`)
- **Privacy-Preserving Rate Limiter & Honeypot:** Băm IP trên RAM bằng HMAC-SHA256 + CSPRNG salt xoay mỗi 60 phút (**0 IP lưu DB/log**), theo dõi thống kê chặn trực tiếp (`blockedSpam`, `blockedGibberish`, `blockedPromptInjection`, `blockedImageGate`, `blockedBruteForce`), bẫy `.hp-trap-field` (`hp_website`), lọc gibberish/link rác (giữ ngoại lệ cho cụm cầu cứu khẩn cấp).
- **3-Layer Prompt Locking:** Layer 1 pre-LLM regex/deobfuscation firewall trên cả text và `ocrText` (`0` Cloud AI calls); Layer 2 `<untrusted_student_input>`/`<untrusted_ocr_text>` XML sandboxing + `IMMUTABLE_CORE_DIRECTIVE` + `temperature: 0.1`/`0.35`; Layer 3 `guardAiAnalysisOutput` & `guardAiChatOutput` chặn rò rỉ prompt và code block lạc đề.

### 4. Quy trình 6 Trạng thái, Phản hồi Học sinh, Bảng Xếp hạng & Kho Niêm phong Bằng chứng (`database.js`, `server.js`, `public/admin.js`, `public/student.js`)
- **6-State Case Lifecycle & Lịch sử Trạng thái:** Chuẩn hóa trạng thái `NEW` (*Chờ xử lý*), `IN_PROGRESS` (*Đang xử lý*), `WAITING_STUDENT` (*Chờ học sinh phản hồi*), `RESOLVED` (*Đã xử lý*), `SEALED_ARCHIVE` (*Đã đánh giá & Niêm phong*), `DELETED` (*Đã xóa mềm*) kèm `statusHistory` và `statusHistory` UI trên cả hai phân hệ.
- **Mở lại Ca & Cổng Đánh giá Ẩn danh:** Khi hồ sơ ở trạng thái `RESOLVED`, học sinh có thể bấm **Mình vẫn cần hỗ trợ thêm** (chuyển lại `IN_PROGRESS`) hoặc chấm điểm 1–5 sao + 3 tiêu chí (*Tốc độ*, *Đồng cảm*, *Hữu ích*) + góp ý ẩn danh lưu vào `counselor_feedbacks` (mã hóa AES-256-GCM).
- **Bảng Xếp hạng Tổ Tư vấn (`/admin/leaderboard`):** Xếp hạng công bằng theo công thức **Bayesian Average**, hỗ trợ lọc theo tuần/tháng/học kỳ/toàn thời gian, hiển thị SLA phản hồi TB & tỷ lệ hài lòng ≥ 4★; `SUPER_ADMIN` xem được toàn bộ góp ý, `COUNSELOR` chỉ xem góp ý dành cho chính mình.
- **Token Shredding & Encrypted Evidence Vault (Break-Glass):** Khi học sinh gửi đánh giá hoặc bấm **Xóa báo cáo & Hủy mã tra cứu**, hệ thống hủy vĩnh viễn `tokenHash`/`pinHash` (`null` + `isPublicLookupRevoked: true`, lookup trả 404 thống nhất), đánh dấu `isSealedEvidence: true`, tính `evidenceIntegrityHash` (SHA-256 với `TOKEN_PEPPER`), khóa chỉnh sửa mọi API (`403 SEALED_EVIDENCE_READ_ONLY`) và ẩn ca khỏi hàng đợi hằng ngày. Chỉ `SUPER_ADMIN` mở xem lại qua **Kho Niêm phong Bằng chứng** bằng giao thức **Break-Glass** (xác thực lại mật khẩu + lý do tối thiểu 15 ký tự, tự động kiểm tra toàn vẹn SHA-256 & ghi Audit Log `UNSEAL_EVIDENCE_VIEW`).

### 5. Quản trị Ca Tư vấn, Bảo mật Phiên & Kiểm toán Bất biến (`server.js`, `database.js`, `public/admin.js`)
- **Bảo mật Tài khoản & Phiên RBAC:** Chính sách mật khẩu mạnh (`>= 8` ký tự gồm hoa, thường, số, ký tự đặc biệt); bắt buộc đổi mật khẩu lần đầu (`mustChangePassword` -> `403 MUST_CHANGE_PASSWORD`); tự khóa tạm tài khoản 15 phút sau 5 lần đăng nhập sai (`423 ACCOUNT_TEMP_LOCKED` + SSE `security_alert`); `tokenVersion` hỗ trợ **Force Logout mọi thiết bị** (`401 TOKEN_REVOKED`); tự động đăng xuất trên trình duyệt sau **30 phút không thao tác**.
- **Điều phối & Xử lý Hồ sơ theo `caseCode`:** Nhận xử lý ca (`claim`), phân công tư vấn viên (`assign`, `SUPER_ADMIN`), ghi chú nội bộ mã hóa (`internalNotes`, ẩn hoàn toàn với học sinh), điều chỉnh mức rủi ro có lý do & lịch sử (`riskHistory`), gắn thẻ (`tags`), khóa/mở khóa chat chống quấy rối (`isChatLocked` -> `403 CASE_CHAT_LOCKED`), và mẫu phản hồi nhanh (`replyTemplates.js`).
- **Nhật ký Kiểm toán Bất biến (`audit_logs`) & Giám sát Hệ thống:** Chặn sửa/xóa ở cấp Mongoose schema; chỉ `SUPER_ADMIN` được truy vấn `/api/admin/audit-logs`, xem `/api/admin/system-health` (hiển thị `GEMINI_API_KEYS` dạng ẩn `AIza...1234`, trạng thái MongoDB/Rust/LocalGuard), xem biểu đồ xu hướng & thời gian phản hồi trung bình, và xuất thống kê ẩn danh (`/api/admin/analytics/export`, **0% nội dung thô học sinh**).
- **AppSec Headers & Sanitization:** Helmet strict CSP (`script-src 'self'`), strict CORS (`ALLOWED_ORIGINS`), chống NoSQL Injection (`sanitizeNoSqlPayload`), chống XSS (`sanitizeXssText`), validate ObjectId/Query bằng Zod và che giấu stack trace ở `production`.

---

## Cài đặt, Biên dịch & Chạy Local

**Yêu cầu:**
- Node.js `>= 22.0.0`
- MongoDB URI (MongoDB Atlas hoặc Local MongoDB)
- Rust toolchain (`rustc` & `cargo` stable) để biên dịch `native_core/safeschool_native.node`

```bash
npm install
cp .env.example .env
# Cấu hình MONGODB_URI, JWT_SECRET, TOKEN_PEPPER, DATA_ENCRYPTION_KEY,
# DEFAULT_ADMIN_USER, DEFAULT_ADMIN_PASS, GEMINI_API_KEYS vào .env

# Biên dịch module Rust N-API và CSS production
npm run build:native
npm run build:css

# Khởi tạo index & tài khoản SUPER_ADMIN mặc định
npm run db:init

# Khởi chạy server
npm start
```

### Kiểm thử tự động

Chạy đầy đủ cả 5 bộ kiểm thử (`tests/api.test.js`, `tests/security_and_core.test.js`, `tests/anonymity_and_admin.test.js`, `tests/workflow_vault_leaderboard.test.js`, `tests/ocr_speed_and_features.test.js`):

```bash
npm test
```

---

## Triển khai Docker & Render (`Dockerfile` + `render.yaml`)

Dự án cung cấp sẵn `Dockerfile` multi-stage (Stage `builder` cài Rust stable biên dịch `native_core` + `npm ci`; Stage `runner` chạy `node:22-bookworm-slim` kèm `tesseract-ocr` + `tesseract-ocr-vie`/`eng` và mô hình local `assets/ocr_models/` dưới user non-root `node` với `HEALTHCHECK` trên `/healthz`) và file Render Blueprint `render.yaml` (`runtime: docker`).

### Chạy bằng Docker Local

```bash
docker build -t safeschool-ai .
docker run -p 3000:3000 --env-file .env safeschool-ai
```

### Triển khai lên Render

1. Push repository lên GitHub và tạo **Blueprint** hoặc **Web Service** (`runtime: docker`, `healthCheckPath: /healthz`) trên [Render](https://render.com) — Render sẽ tự đọc `render.yaml` và `Dockerfile`.
2. Cấu hình các **Environment Variables** bảo mật trên Render Dashboard (tuyệt đối không commit secret vào Git):

| Biến môi trường | Bắt buộc | Mô tả |
| --- | --- | --- |
| `NODE_ENV` | Có | Đặt `production` |
| `MONGODB_URI` | Có | Chuỗi kết nối MongoDB Atlas |
| `JWT_SECRET` | Có | Chuỗi ngẫu nhiên >= 32 ký tự (`render.yaml` dùng `generateValue: true`) |
| `TOKEN_PEPPER` | Có | Pepper 64-hex / >= 32 ký tự cho HMAC-SHA256 Token (`generateValue: true`) |
| `DATA_ENCRYPTION_KEY` | Có | Khóa 64-hex / >= 32 ký tự cho AES-256-GCM mã hóa DB (`generateValue: true`) |
| `DEFAULT_ADMIN_USER` | Có | Tên đăng nhập `SUPER_ADMIN` khởi tạo lần đầu (mặc định `admin`) |
| `DEFAULT_ADMIN_PASS` | Có | Mật khẩu mạnh `SUPER_ADMIN` khởi tạo lần đầu (đặt trên Render Dashboard) |
| `GEMINI_API_KEYS` | Khuyên dùng | Các Google AI Studio API Key cách nhau bằng `;` |
| `GEMINI_MODEL` | Tùy chọn | Mặc định `gemini-3.5-flash-lite` |
| `OCR_ENABLED` | Tùy chọn | `true` (bật Local OCR Tesseract + mô hình nhúng `assets/ocr_models/`) |
| `OCR_WORKER_POOL_SIZE` | Tùy chọn | Số worker giữ nóng trong RAM (Render Free 512MB khuyên dùng `1`) |
| `AI_TIMEOUT_MS` | Tùy chọn | Fast-fail timeout (ms) mỗi key trước khi xoay vòng / chuyển Local Fallback (mặc định `7000`) |
| `APP_URL` | Khuyên dùng | URL công khai (vd `https://safeschool-ai.onrender.com`) dùng trong link cảnh báo Mức 3 |
| `TELEGRAM_BOT_TOKEN` | Tùy chọn | Bot Token Telegram bắn cảnh báo khẩn Mức 3 (Zero Content Leak) |
| `TELEGRAM_CHAT_ID` | Tùy chọn | Chat ID / Group ID Telegram nhận thông báo Tổ tư vấn |
| `ALERT_EMAIL_TO` | Tùy chọn | Email nhận cảnh báo Mức 3 (qua `RESEND_API_KEY` hoặc `SMTP_*`) |
| `RESEND_API_KEY` / `SMTP_*` | Tùy chọn | Cấu hình Resend API hoặc SMTP (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`) |
| `ALLOWED_ORIGINS` | Khuyên dùng | Danh sách origin hợp lệ cách nhau bằng dấu `,` (vd `https://safeschool-ai.onrender.com`) |
| `NATIVE_CONCURRENCY_LIMIT` | Tùy chọn | Số tác vụ Rust/OCR song song tối đa (khuyên dùng `2` cho gói 512MB RAM) |
