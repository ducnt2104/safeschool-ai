# SafeSchool AI — Lá chắn Số Học đường (Rust Native Core + Anti-Spam & AppSec Hardened)

Nền tảng web Full-Stack hỗ trợ **phát hiện sớm bắt nạt trực tuyến**, **kiểm định chất lượng & giám định ảnh cục bộ bằng Rust N-API**, **Local OCR tiết kiệm Token AI**, **sơ cứu tâm lý 24/7 tức thì (0s)**, **tường lửa chống Prompt Injection 3 lớp** và **tư vấn học đường ẩn danh 2 chiều** dành cho học sinh THPT — phát triển bởi **Team Victer - DNT (Nguyễn Tiến Đức - Trường THPT Tôn Đức Thắng, xã Tà Lài, Thành phố Đồng Nai)**.

---

## Kiến trúc Bảo mật & Hiệu năng Toàn diện

### 1. Rust Native Core (`native_core/` + `src/services/nativeCore.js`)
Module N-API viết bằng Rust (`napi` v2, `image` v0.25, `sha2`, `hex`) biên dịch thành `native_core/safeschool_native.node`, chạy bất đồng bộ với **Concurrency Semaphore** (`NATIVE_CONCURRENCY_LIMIT`, mặc định `2`) giúp tối ưu RAM trên môi trường container 512MB và tự động fallback an toàn sang Sharp/JS nếu chưa có binary native:
- **Magic Bytes Gate:** Chỉ chấp nhận ảnh thật JPEG (`FF D8 FF`), PNG (`89 50 4E 47 0D 0A 1A 0A`) và WebP (`RIFF....WEBP`); chặn ngay các file `.txt`/`.html`/`.exe` bị đổi đuôi giả mạo (`INVALID_IMAGE_MAGIC`).
- **Decompression Bomb Protection:** Kiểm tra kích thước header (`ImageReader::into_dimensions`) trước khi giải mã pixel; từ chối ảnh vượt quá `4096×4096` hoặc `16.77 MP` (`IMAGE_BOMB_REJECTED`) và ảnh hỏng (`CORRUPTED_IMAGE`).
- **Image Quality Gate:** Chặn ảnh quá nhỏ `< 24×24` (`IMAGE_TOO_SMALL`), ảnh tối đen/trắng xóa/phẳng thiếu tương phản (`IMAGE_BLANK_OR_DARK`), ảnh mờ theo Laplacian Variance & Edge P95 (`IMAGE_TOO_BLURRY`), và nhiễu ngẫu nhiên thuần túy (`IMAGE_NOISE_GARBAGE`) trước khi chạy OCR hay gọi Cloud AI (**0 Cloud AI calls**).
- **Local AI/Edited Image Forensics:** Quét metadata (`tEXt`/`iTXt`/`zTXt`, EXIF/XMP/C2PA) tìm dấu vết *Stable Diffusion, ComfyUI, Midjourney, DALL-E, Photoshop, Canva...*, kết hợp xấp xỉ **Error Level Analysis (ELA Q=90)** và kiểm tra độ đồng nhất nhiễu lưới 4×4 để tính `authenticityScore` (0–100) và `suspectedAiOrEdited`. **Không tự ý xóa bằng chứng** — hồ sơ vẫn được lưu và gắn cờ cảnh báo rõ ràng trên Dashboard Tư vấn viên.
- **Fast Hashing & OCR Preprocessing:** Tính `SHA-256`, `dHash` 64-bit, `pHash` 64-bit (DCT 32×32), `SimHash` 64-bit cho văn bản, và tiền xử lý ảnh OCR (tự nhận diện nền Dark Mode để đảo màu thông minh nhưng giữ nguyên ảnh nền trong suốt RGBA).

### 2. Multi-Layer Anti-Spam & Local Guard (`src/services/localGuard.js` + `src/services/lruCache.js`)
- **Privacy-Preserving Sliding Window Rate Limiter:** Dùng CSPRNG 32-byte salt tự xoay vòng mỗi 60 phút để băm `HMAC-SHA256(salt, clientIp)` hoàn toàn trên RAM; **tuyệt đối không lưu IP vào MongoDB hay log**. Chặn flood bằng HTTP `429` kèm header `Retry-After`.
- **Hidden Honeypot (`hp_website`):** Trường bẫy ẩn `.hp-trap-field` trong form báo cáo và chat; bot tự điền sẽ bị chặn ngay với `400 BOT_DETECTED`.
- **Gibberish & Scam Filter (`detectSpamOrGibberish`):** Chặn văn bản rác (`< 8` ký tự khi không có ảnh, ký tự lặp `aaaaaaa`, bàn phím vô nghĩa `asdfghjkl`, chỉ toàn emoji, link lừa đảo/cá cược) với **0 Cloud AI calls**, nhưng vẫn có danh sách ngoại lệ cho cụm từ cầu cứu khẩn cấp (vd: *"cứu em"*, *"tự tử"*).
- **Local LRU TTL Cache & Deduplication:** Kết hợp `SHA-256`, `dHash`, `pHash`, `SimHash` 64-bit và `Jaccard / Cosine Similarity` để chặn gửi lặp liên tiếp và tái sử dụng phân tích hợp lệ.

### 3. Phòng thủ Prompt Injection 3 Lớp (`src/services/promptDefense.js` + `src/services/aiAnalyzer.js`)
- **Lớp 1 — Pre-LLM Firewall (`scanPromptInjection`):** Chuẩn hóa NFKC, loại ký tự zero-width, phát hiện kỹ thuật né bằng khoảng trắng/dấu chấm/leetspeak (`i g n o r e`, `1gn0r3`) và từ khóa jailbreak/lạc đề tiếng Việt + tiếng Anh trên cả nội dung nhập **lẫn `ocrText` trích xuất từ ảnh** (*Anti-Indirect Prompt Injection*). Trả về câu từ chối chuẩn (`STANDARD_REFUSAL_MESSAGE`) với **0 Cloud AI calls**.
- **Lớp 2 — XML Sandboxing & Immutable Directive:** Đóng gói dữ liệu không tin cậy trong `<untrusted_student_input>` và `<untrusted_ocr_text>` (thoát thẻ đóng giả mạo), áp dụng `IMMUTABLE_CORE_DIRECTIVE`, nhiệt độ thấp (`temperature: 0.1` phân tích / `0.35` chat) và ép kiểu JSON Schema + Zod.
- **Lớp 3 — Post-LLM Output Guard (`guardAiAnalysisOutput` & `guardAiChatOutput`):** Kiểm tra đầu ra từ Gemini; nếu phát hiện dấu hiệu tuân theo jailbreak, rò rỉ system prompt hoặc sinh code block lạc đề sẽ lập tức thay thế bằng `STANDARD_REFUSAL_MESSAGE` và gắn cờ `is_off_topic: true`.

### 4. AppSec, MongoDB Zero-Identity & Phân quyền RBAC
- **HTTP Security Headers (`helmet`):** Chính sách CSP chặt chẽ (`script-src 'self'` không `unsafe-inline` nhờ tách `public/theme-init.js`), `X-Frame-Options`, `X-Content-Type-Options`, HSTS ở môi trường `production`.
- **Strict CORS:** Chỉ cho phép same-origin hoặc các domain khai báo trong `ALLOWED_ORIGINS`; mọi cross-origin trái phép bị chặn với `403 CORS_FORBIDDEN`.
- **NoSQL Injection & XSS Defense:** Middleware `sanitizeNoSqlPayload` loại bỏ đệ quy các key bắt đầu bằng `$` hoặc chứa `.`; `sanitizeXssText` lọc thẻ nguy hiểm (`<script>`, `on*=`, `javascript:`, `<iframe>`) trước khi lưu DB; validate `:id` ObjectId và query params bằng `Zod`.
- **Error Sanitization:** Tuyệt đối không rò rỉ `err.stack`, đường dẫn nội bộ hay lỗi DB ra HTTP response.
- **MongoDB Zero-Identity & RBAC:** Lưu trữ 3 collection (`reports`, `messages`, `users`) với `strict: true`; tách biệt `/`, `/admin`, `/counselor`; hỗ trợ `SUPER_ADMIN` / `COUNSELOR`, Red Alert SSE (Mức 3) và xoay vòng `GEMINI_API_KEYS` phân cách bởi `;`.

---

## Cài đặt, Biên dịch & Chạy Local

**Yêu cầu:**
- Node.js `>= 22.0.0`
- MongoDB URI (MongoDB Atlas hoặc Local MongoDB)
- Rust toolchain (`rustc` & `cargo` stable) nếu muốn tự biên dịch lại `native_core/safeschool_native.node`

```bash
npm install
cp .env.example .env
# Cấu hình MONGODB_URI, JWT_SECRET, DEFAULT_ADMIN_USER, DEFAULT_ADMIN_PASS, GEMINI_API_KEYS vào .env

# Biên dịch module Rust N-API và CSS production
npm run build:native
npm run build:css

# Khởi tạo index & tài khoản SUPER_ADMIN mặc định
npm run db:init

# Khởi chạy server
npm start
```

### Kiểm thử tự động

Chạy đầy đủ cả bộ kiểm thử hồi quy API/DB (`tests/api.test.js`) và bộ kiểm thử bảo mật, Rust core, Quality Gate, Forensics, Prompt Locking & AppSec (`tests/security_and_core.test.js`):

```bash
npm test
```

---

## Triển khai Docker & Render (`Dockerfile` + `render.yaml`)

Dự án cung cấp sẵn `Dockerfile` multi-stage (Stage `builder` cài Rust stable biên dịch `native_core` + `npm ci`; Stage `runner` chạy `node:22-bookworm-slim` dưới user non-root `node` với `HEALTHCHECK` trên `/api/health`) và file Render Blueprint `render.yaml` (`runtime: docker`).

### Chạy bằng Docker Local

```bash
docker build -t safeschool-ai .
docker run -p 3000:3000 --env-file .env safeschool-ai
```

### Triển khai lên Render

1. Push repository lên GitHub và tạo **Blueprint** hoặc **Web Service** (`runtime: docker`, `healthCheckPath: /api/health`) trên [Render](https://render.com) — Render sẽ tự đọc `render.yaml` và `Dockerfile`.
2. Cấu hình các **Environment Variables** bảo mật trên Render Dashboard (tuyệt đối không commit secret vào Git):

| Biến môi trường | Bắt buộc | Mô tả |
| --- | --- | --- |
| `NODE_ENV` | Có | Đặt `production` |
| `MONGODB_URI` | Có | Chuỗi kết nối MongoDB Atlas |
| `JWT_SECRET` | Có | Chuỗi ngẫu nhiên >= 32 ký tự (`render.yaml` dùng `generateValue: true`) |
| `DEFAULT_ADMIN_USER` | Có | Tên đăng nhập `SUPER_ADMIN` khởi tạo lần đầu (mặc định `admin`) |
| `DEFAULT_ADMIN_PASS` | Có | Mật khẩu `SUPER_ADMIN` khởi tạo lần đầu (đặt trên Render Dashboard) |
| `GEMINI_API_KEYS` | Khuyên dùng | Các Google AI Studio API Key cách nhau bằng `;` |
| `GEMINI_MODEL` | Tùy chọn | Mặc định `gemini-3.5-flash-lite` |
| `OCR_ENABLED` | Tùy chọn | `true` (bật Local OCR Tesseract.js `vie+eng`) |
| `ALLOWED_ORIGINS` | Khuyên dùng | Danh sách origin hợp lệ cách nhau bằng dấu `,` (vd `https://safeschool-ai.onrender.com`) |
| `NATIVE_CONCURRENCY_LIMIT` | Tùy chọn | Số tác vụ Rust/OCR song song tối đa (khuyên dùng `2` cho gói 512MB RAM) |
