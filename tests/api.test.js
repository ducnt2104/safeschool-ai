'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const sharp = require('sharp');

const { createApp, parseImageDataUrl } = require('../server');
const { createMemoryDatabase } = require('../database');
const { ReportModel, MessageModel, UserModel } = require('../src/db/models');
const { parseGeminiApiKeys, createApiKeyPool } = require('../src/services/apiKeyPool');
const {
  computeSha256,
  computeImageDHash,
  hammingDistanceHex,
  normalizeText,
  jaccardSimilarity,
  cosineSimilarity,
  tokenizeText,
  findDuplicateImage,
  findDuplicateContent,
} = require('../src/services/dedup');
const { createOcrService, preprocessImageForOcr } = require('../src/services/ocr');
const { hashPassword } = require('../src/services/auth');
const { createGeminiAiRunner } = require('../src/services/aiAnalyzer');

const SAMPLE_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function makeAnalysisStub(overrides = {}) {
  return {
    risk_level: 2,
    category: 'Miệt thị ngoại hình (Body Shaming)',
    confidence_score: 91,
    evidence_excerpt: 'Bình luận chế giễu ngoại hình trong nhóm chat lớp.',
    detected_signals: 'Phát hiện ngôn từ miệt thị lặp lại và lôi kéo người khác hùa theo.',
    legal_psych_impact:
      'Gây tổn thương lòng tự trọng; vi phạm Quy tắc ứng xử QĐ 874/QĐ-BTTTT và Luật An ninh mạng 2018.',
    psychological_first_aid:
      'Thầy cô và SafeSchool AI luôn lắng nghe và bảo vệ em. Lỗi hoàn toàn không thuộc về em.',
    actionable_steps: [
      'Chụp toàn màn hình giữ nguyên ngày giờ, URL và ID tài khoản.',
      'Chặn và báo cáo tài khoản vi phạm trên Facebook/Zalo/TikTok.',
      'Theo dõi Mã Tra Cứu ẩn danh để nhận hướng dẫn từ Tổ Tư vấn.',
    ],
    ...overrides,
  };
}

function parseSsePayload(rawText) {
  const events = [];
  for (const block of String(rawText || '').split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue;
    let eventName = 'message';
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length > 0) {
      events.push({ event: eventName, data: JSON.parse(dataLines.join('\n')) });
    }
  }
  return events;
}

async function startTestServer(options = {}) {
  const db = options.db || createMemoryDatabase();
  if (options.seedAdmin !== false) {
    await db.seedDefaultSuperAdmin({
      username: options.adminUser || 'admin',
      password: options.adminPass || 'AdminPass@2026',
      fullName: 'Tổ trưởng Tổ tư vấn',
    });
  }

  const capturedCalls = {
    analyze: [],
    chat: [],
  };

  const defaultStubRunner = options.useDefaultAiRunner
    ? undefined
    : options.aiRunner === undefined
      ? {
          async analyze(payload) {
            capturedCalls.analyze.push(payload);
            return makeAnalysisStub(options.stubOverrides);
          },
          async analyzeStream({ onPartial, ...payload }) {
            capturedCalls.analyze.push(payload);
            if (typeof onPartial === 'function') {
              onPartial({ risk_level: 2, category: 'Miệt thị ngoại hình (Body Shaming)' });
              onPartial({
                psychological_first_aid:
                  'Thầy cô và SafeSchool AI luôn lắng nghe và bảo vệ em. Lỗi hoàn toàn không thuộc về em.',
              });
            }
            return makeAnalysisStub(options.stubOverrides);
          },
          async chat(payload) {
            capturedCalls.chat.push(payload);
            return {
              reply: 'Em hãy giữ bình tĩnh, chụp màn hình bằng chứng và trao đổi với Tổ Tư vấn nhé.',
              interactionId: `int-test-${capturedCalls.chat.length}`,
            };
          },
          async chatStream({ onDelta, ...payload }) {
            capturedCalls.chat.push(payload);
            const parts = [
              'Em hãy giữ bình tĩnh, ',
              'chụp màn hình bằng chứng và báo ngay cho Tổ Tư vấn nhé.',
            ];
            for (const part of parts) {
              if (typeof onDelta === 'function') onDelta(part);
            }
            return {
              reply: parts.join(''),
              interactionId: `int-stream-${capturedCalls.chat.length}`,
              modelUsed: options.geminiModel ?? 'gemini-3.5-flash-lite',
            };
          },
        }
      : options.aiRunner;

  const { app, ocrService, apiKeyPool } = createApp({
    db,
    jwtSecret: options.jwtSecret || 'test-jwt-secret-key-at-least-32-chars-long',
    geminiApiKeys: options.geminiApiKeys ?? 'AIza-test-key-1;AIza-test-key-2',
    geminiModel: options.geminiModel ?? 'gemini-3.5-flash-lite',
    ocrEnabled: options.ocrEnabled ?? false,
    ocrService: options.ocrService,
    aiRunner: defaultStubRunner,
    loginRateLimit: options.loginRateLimit,
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  async function request(urlPath, { method = 'GET', headers = {}, body } = {}) {
    const reqHeaders = { ...headers };
    let payload;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      reqHeaders['content-type'] = 'application/json';
    }
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: reqHeaders,
      body: payload,
    });
    const contentType = res.headers.get('content-type') || '';
    const data = contentType.includes('application/json')
      ? await res.json()
      : await res.text();
    return { status: res.status, headers: res.headers, data };
  }

  async function close() {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await ocrService?.terminate?.();
    await db.close();
  }

  return { baseUrl, db, ocrService, apiKeyPool, capturedCalls, request, close };
}

test('Mongoose schemas enforce 3-level risk, valid status/roles, and strict Zero-Identity', async () => {
  const validTokenHash = 'a'.repeat(64);
  const validReport = new ReportModel({
    caseCode: 'CASE-2026-AB23CD',
    tokenHash: validTokenHash,
    riskLevel: 3,
    urgentAlert: true,
    category: 'Đe dọa bạo lực / Tống tiền',
    status: 'NEW',
    ip: '192.168.1.1', // strict: true phải loại bỏ hoàn toàn trường PII
    realName: 'Nguyễn Văn A',
    tokenId: 'SS-PLAIN-TEXT-SHOULD-BE-STRIPPED',
  });
  await validReport.validate();
  assert.equal(validReport.get('ip'), undefined);
  assert.equal(validReport.get('realName'), undefined);
  assert.equal(validReport.get('tokenId'), undefined);

  const invalidRisk4 = new ReportModel({
    caseCode: 'CASE-2026-AB23CD',
    tokenHash: validTokenHash,
    riskLevel: 4,
    category: 'Test',
  });
  await assert.rejects(() => invalidRisk4.validate(), /riskLevel/);

  const invalidOldEnum = new ReportModel({
    caseCode: 'CASE-2026-AB23CD',
    tokenHash: validTokenHash,
    riskLevel: 'CRITICAL',
    category: 'Test',
  });
  await assert.rejects(() => invalidOldEnum.validate());

  const validMsg = new MessageModel({
    caseCode: 'CASE-2026-AB23CD',
    senderRole: 'AI',
    content: 'Phản hồi sơ cứu tâm lý.',
  });
  await validMsg.validate();

  const validUser = new UserModel({
    username: 'counselor01',
    passwordHash: 'hashed',
    fullName: 'Cô Lan',
    role: 'COUNSELOR',
  });
  await validUser.validate();
});

test('GEMINI_API_KEYS parser cleans quotes/spaces and key pool rotates on 429/403', async () => {
  const parsed = parseGeminiApiKeys('  "AIzaKey1 ; AIzaKey2 ; ; \'AIzaKey3\'; AIzaKey1"  ');
  assert.deepEqual(parsed, ['AIzaKey1', 'AIzaKey2', 'AIzaKey3']);
  assert.deepEqual(parseGeminiApiKeys('""'), []);

  const rrPool = createApiKeyPool('"K1; K2; K3"');
  assert.equal(rrPool.getPoolStatus().totalKeys, 3);
  assert.equal(rrPool.acquireNextKey(), 'K1');
  assert.equal(rrPool.acquireNextKey(), 'K2');
  assert.equal(rrPool.acquireNextKey(), 'K3');
  assert.equal(rrPool.acquireNextKey(), 'K1');

  // Pool mới: K1 trả lỗi 429, K2 trả lỗi 403 -> xoay ngay sang K3 trong cùng 1 request!
  const pool = createApiKeyPool('"K1; K2; K3"');
  const calls = [];
  const res = await pool.executeWithRotation(async (key) => {
    calls.push(key);
    if (key === 'K1') {
      const err = new Error('RESOURCE_EXHAUSTED');
      err.status = 429;
      throw err;
    }
    if (key === 'K2') {
      const err = new Error('Quota exceeded');
      err.status = 403;
      throw err;
    }
    return `ok-with-${key}`;
  });
  assert.equal(res, 'ok-with-K3');
  assert.deepEqual(calls, ['K1', 'K2', 'K3']);
  assert.equal(pool.getPoolStatus().activeKeys, 1);
  assert.equal(pool.getPoolStatus().coolingDownKeys, 2);
});

test('Deduplication detects exact/perceptual images (dHash) and normalized/similar texts', async () => {
  const svg1 = Buffer.from(
    '<svg width="400" height="200" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="#ffffff"/><rect x="20" y="30" width="280" height="45" rx="10" fill="#0f766e"/><rect x="80" y="100" width="290" height="55" rx="10" fill="#334155"/></svg>'
  );
  const svg2 = Buffer.from(
    '<svg width="400" height="200" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="#0f172a"/><circle cx="200" cy="100" r="70" fill="#e11d48"/></svg>'
  );

  const png1 = await sharp(svg1).png().toBuffer();
  const jpg1Resized = await sharp(svg1).resize(320, 160).jpeg({ quality: 75 }).toBuffer();
  const png2 = await sharp(svg2).png().toBuffer();

  const dHash1 = await computeImageDHash(png1);
  const dHash1Resized = await computeImageDHash(jpg1Resized);
  const dHash2 = await computeImageDHash(png2);

  assert.equal(dHash1.length, 16);
  assert.ok(hammingDistanceHex(dHash1, dHash1Resized) <= 6);
  assert.ok(hammingDistanceHex(dHash1, dHash2) > 6);

  const recent = [
    {
      caseCode: 'CASE-2026-ORIG23',
      imageHash: computeSha256(png1),
      imagePerceptualHash: dHash1,
      contentHash: computeSha256(normalizeText('Cả nhóm chat đang tẩy chay và nói xấu bạn An liên tục!')),
      contentTokens: tokenizeText('Cả nhóm chat đang tẩy chay và nói xấu bạn An liên tục!'),
    },
  ];

  const exactImgMatch = findDuplicateImage({
    imageHash: computeSha256(png1),
    imagePerceptualHash: dHash1,
    recentReports: recent,
  });
  assert.equal(exactImgMatch?.reason, 'IMAGE_EXACT');

  const similarImgMatch = findDuplicateImage({
    imageHash: computeSha256(jpg1Resized),
    imagePerceptualHash: dHash1Resized,
    recentReports: recent,
  });
  assert.equal(similarImgMatch?.reason, 'IMAGE_SIMILAR');

  const textExact = findDuplicateContent({
    combinedText: '   CẢ NHÓM CHAT ĐANG TẨY CHAY VÀ NÓI XẤU BẠN AN LIÊN TỤC   ',
    recentReports: recent,
  });
  assert.equal(textExact?.reason, 'TEXT_EXACT');

  const tA = tokenizeText('Nhóm lớp đang tẩy chay và nói xấu mình mỗi ngày');
  const tB = tokenizeText('Nhóm lớp đang tẩy chay và nói xấu mình');
  assert.ok(jaccardSimilarity(tA, tB) > 0.7);
  assert.ok(cosineSimilarity(tA, tB) > 0.8);
});

test('Local OCR (tesseract.js vie+eng + sharp dark-mode inversion) extracts text and Cloud AI receives text-only', async (t) => {
  const ocrService = createOcrService({ enabled: true });

  // Tạo ảnh chụp màn hình Dark Mode giả lập Messenger/Zalo
  const darkSvg = Buffer.from(
    `<svg width="860" height="220" xmlns="http://www.w3.org/2000/svg">
      <rect width="100%" height="100%" fill="#111827"/>
      <text x="30" y="90" font-family="Arial, sans-serif" font-size="34" fill="#F9FAFB">Mày bị điên à? Đừng hòng yên thân!</text>
      <text x="30" y="155" font-family="Arial, sans-serif" font-size="28" fill="#E5E7EB">Tao sẽ đăng ảnh lên nhóm lớp</text>
    </svg>`
  );
  const darkPngBuf = await sharp(darkSvg).png().toBuffer();
  const darkDataUrl = `data:image/png;base64,${darkPngBuf.toString('base64')}`;

  const ctx = await startTestServer({ ocrService });
  t.after(() => ctx.close());

  const res = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      grade_level: '11',
      text: '',
      imageDataUrl: darkDataUrl,
    },
  });

  assert.equal(res.status, 201);
  assert.equal(res.data.ok, true);
  assert.match(res.data.ocrText, /điên|yên thân|nhóm lớp/i);
  assert.equal(res.data.ocrMeta.darkModeInverted, true);
  assert.equal(ctx.capturedCalls.analyze.length, 1);
  // Xác minh tuyệt đối KHÔNG gửi file ảnh lên Cloud AI (tiết kiệm Token Vision)
  assert.equal(ctx.capturedCalls.analyze[0].image, undefined);
  assert.match(ctx.capturedCalls.analyze[0].ocrText, /điên|yên thân|nhóm lớp/i);
});

test('Student Portal: separated HTML portals, 3-level risk, deduplication cache hit, 2-way chat & 0s instant AI chat', async (t) => {
  const ctx = await startTestServer({ geminiApiKeys: 'AIza-key-1;AIza-key-2' });
  t.after(() => ctx.close());

  // Kiểm tra 2 phân hệ HTML tách biệt & đã gỡ bỏ cấu trúc 4 mức / PIN cũ
  const studentHtml = await ctx.request('/');
  assert.equal(studentHtml.status, 200);
  assert.match(studentHtml.data, /mobile-bottom-nav/);
  assert.match(studentHtml.data, /href="\/admin"/);
  assert.doesNotMatch(studentHtml.data, /11092026|demoPinHint|HIGH|CRITICAL/);

  const adminHtml = await ctx.request('/admin');
  assert.equal(adminHtml.status, 200);
  assert.match(adminHtml.data, /admin-login-form/);
  assert.match(adminHtml.data, /SUPER_ADMIN/);
  assert.doesNotMatch(adminHtml.data, /11092026/);

  const configRes = await ctx.request('/api/config/status');
  assert.equal(configRes.status, 200);
  assert.deepEqual(configRes.data.riskLevels, [1, 2, 3]);
  assert.equal(configRes.data.apiKeyPool.totalKeys, 2);
  assert.equal(configRes.data.demoPinHint, undefined);

  // Gửi báo cáo qua SSE /api/reports/stream
  const streamRes = await ctx.request('/api/reports/stream', {
    method: 'POST',
    body: {
      grade_level: '10',
      text: 'Nhóm chat lớp 10A2 liên tục đăng ảnh chế giễu ngoại hình và kêu gọi tẩy chay mình.',
      student_note: 'Em đang rất buồn và lo lắng.',
    },
  });
  assert.equal(streamRes.status, 200);
  const events = parseSsePayload(streamRes.data);
  const doneEv = events.find((e) => e.event === 'done');
  assert.ok(doneEv);
  assert.equal(doneEv.data.ok, true);
  assert.equal(doneEv.data.report.riskLevel, 2);
  assert.match(
    doneEv.data.report.tokenId,
    /^SS-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}(-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}){4}$/
  );
  assert.match(
    doneEv.data.report.caseCode,
    /^CASE-\d{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4,8}$/
  );
  assert.equal(ctx.capturedCalls.analyze.length, 1);

  const tokenId = doneEv.data.report.tokenId;
  const caseCode = doneEv.data.report.caseCode;

  // Gửi lại nội dung trùng lặp (cả text lẫn student_note sau chuẩn hóa) -> chống trùng lặp tái sử dụng kết quả, KHÔNG gọi AI lần 2!
  const dupRes = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      text: '  nhóm chat lớp 10a2 liên tục đăng ảnh chế giễu ngoại hình và kêu gọi tẩy chay mình!  ',
      student_note: '  em đang rất buồn và lo lắng  ',
    },
  });
  assert.equal(dupRes.status, 201);
  assert.equal(dupRes.data.deduplication.isDuplicate, true);
  assert.equal(dupRes.data.deduplication.duplicateOfCaseCode, caseCode);
  assert.equal(dupRes.data.deduplication.duplicateOfTokenId, undefined);
  assert.equal(ctx.capturedCalls.analyze.length, 1);

  // Tra cứu Token ID (Zero-Trace POST + GET compat, không phân biệt hoa/thường) & nhắn tin kèm trợ lý AI
  const postLookup = await ctx.request('/api/student/lookup', {
    method: 'POST',
    body: { tokenId: tokenId.toLowerCase() },
  });
  assert.equal(postLookup.status, 200);
  assert.equal(postLookup.data.report.caseCode, caseCode);

  const lookup = await ctx.request(`/api/reports/${tokenId.toLowerCase()}`);
  assert.equal(lookup.status, 200);
  assert.equal(lookup.data.messages.length, 2); // STUDENT note + AI first-aid
  assert.equal(lookup.data.messages[0].senderRole, 'STUDENT');
  assert.equal(lookup.data.messages[1].senderRole, 'AI');

  const followUp = await ctx.request('/api/student/messages', {
    method: 'POST',
    body: {
      tokenId,
      content: 'Em cần làm gì nếu các bạn tiếp tục nhắn tin xúc phạm?',
      askAi: true,
    },
  });
  assert.equal(followUp.status, 201);
  assert.equal(followUp.data.message.senderRole, 'STUDENT');
  assert.equal(followUp.data.aiMessage.senderRole, 'AI');

  // Chat 24/7 SSE phát event 'instant' ở 0ms trước delta AI
  const chatStream = await ctx.request('/api/chat/stream', {
    method: 'POST',
    body: { message: 'Mình đang bị body shaming trên TikTok' },
  });
  assert.equal(chatStream.status, 200);
  const chatEvents = parseSsePayload(chatStream.data);
  assert.equal(chatEvents[0].event, 'instant');
  assert.ok(chatEvents.some((e) => e.event === 'delta'));
  assert.ok(chatEvents.some((e) => e.event === 'done'));
});

test('Admin/Counselor Portal: JWT Auth, Brute-Force Lockout, Strict RBAC, Level 3 Real-Time Alert & Triage', async (t) => {
  const ctx = await startTestServer({
    adminUser: 'admin',
    adminPass: 'SuperSecret@2026',
    loginRateLimit: { maxAttempts: 3, windowMs: 60000, lockMs: 60000 },
  });
  t.after(() => ctx.close());

  // 1. Chống brute-force đăng nhập
  for (let i = 0; i < 3; i += 1) {
    const fail = await ctx.request('/api/auth/login', {
      method: 'POST',
      body: { username: 'admin', password: 'wrong-password' },
    });
    assert.equal(fail.status, 401);
  }
  const locked = await ctx.request('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'SuperSecret@2026' },
  });
  assert.equal(locked.status, 429);
  assert.equal(locked.data.code, 'RATE_LIMITED');

  // Reset bằng user khác hoặc đăng nhập bằng user khác sau khi tạo? Dùng test khác hoặc tạo counselor bằng token?
  // Kiểm tra đăng nhập thành công với tài khoản SUPER_ADMIN thứ 2 (tạo trực tiếp trong DB để test login sạch không đụng bucket trên)
  const admin2Hash = await hashPassword('Boss@2026');
  await ctx.db.createUser({
    username: 'to_truong',
    passwordHash: admin2Hash,
    fullName: 'Thầy Minh - Tổ trưởng',
    role: 'SUPER_ADMIN',
    createdBy: 'SYSTEM',
  });

  const adminLogin = await ctx.request('/api/auth/login', {
    method: 'POST',
    body: { username: 'to_truong', password: 'Boss@2026' },
  });
  assert.equal(adminLogin.status, 200);
  assert.equal(adminLogin.data.user.role, 'SUPER_ADMIN');
  assert.equal(adminLogin.data.user.passwordHash, undefined);
  assert.match(adminLogin.headers.get('set-cookie') || '', /safeschool_token=.*HttpOnly/i);
  const adminHeaders = { authorization: `Bearer ${adminLogin.data.token}` };

  // 2. SUPER_ADMIN tạo, sửa, đặt lại mật khẩu và khóa/mở khóa tài khoản COUNSELOR
  const createCounselor = await ctx.request('/api/admin/users', {
    method: 'POST',
    headers: adminHeaders,
    body: {
      username: 'co_lan',
      password: 'Counselor@123',
      fullName: 'Cô Nguyễn Lan',
      role: 'COUNSELOR',
    },
  });
  assert.equal(createCounselor.status, 201);
  const counselorId = createCounselor.data.user.id;

  const counselorLogin = await ctx.request('/api/auth/login', {
    method: 'POST',
    body: { username: 'co_lan', password: 'Counselor@123' },
  });
  assert.equal(counselorLogin.status, 200);
  assert.equal(counselorLogin.data.mustChangePassword, true);
  const changePwRes = await ctx.request('/api/auth/change-password', {
    method: 'POST',
    headers: { authorization: `Bearer ${counselorLogin.data.token}` },
    body: { newPassword: 'CounselorNew@2026!' },
  });
  assert.equal(changePwRes.status, 200);
  assert.equal(changePwRes.data.mustChangePassword, false);
  const counselorHeaders = { authorization: `Bearer ${changePwRes.data.token}` };

  // 3. RBAC: COUNSELOR KHÔNG được truy cập API quản lý tài khoản!
  const forbiddenUsersList = await ctx.request('/api/admin/users', { headers: counselorHeaders });
  assert.equal(forbiddenUsersList.status, 403);
  assert.equal(forbiddenUsersList.data.code, 'FORBIDDEN');

  const forbiddenCreate = await ctx.request('/api/admin/users', {
    method: 'POST',
    headers: counselorHeaders,
    body: {
      username: 'hacker',
      password: 'Password@123',
      fullName: 'Hacker',
      role: 'SUPER_ADMIN',
    },
  });
  assert.equal(forbiddenCreate.status, 403);

  // 4. Real-time SSE Alert khi phát sinh ca Mức 3 (Báo động đỏ)
  const sseAbort = new AbortController();
  const alertStreamRes = await fetch(`${ctx.baseUrl}/api/counselor/alerts/stream`, {
    headers: counselorHeaders,
    signal: sseAbort.signal,
  });
  assert.equal(alertStreamRes.status, 200);
  const reader = alertStreamRes.body.getReader();
  const decoder = new TextDecoder();

  const firstChunk = await reader.read();
  assert.match(decoder.decode(firstChunk.value), /event: connected/);

  // Tạo 3 báo cáo với mức 1, 2, 3
  await ctx.request('/api/tickets', {
    method: 'POST',
    body: {
      grade_level: '10',
      reported_text: 'Bạn nói đùa hơi quá trớn trong bình luận.',
      analysis: makeAnalysisStub({ risk_level: 1, category: 'Trêu chọc / Hiểu lầm nhẹ cần theo dõi' }),
    },
  });

  const urgentCreate = await ctx.request('/api/tickets', {
    method: 'POST',
    body: {
      grade_level: '12',
      reported_text: 'Đối tượng nhắn tin đe dọa đánh hội đồng và tống tiền tung ảnh nhạy cảm.',
      analysis: makeAnalysisStub({ risk_level: 3, category: 'Đe dọa bạo lực / Tống tiền' }),
    },
  });
  assert.equal(urgentCreate.status, 201);
  assert.equal(urgentCreate.data.report.urgentAlert, true);
  const urgentCaseCode = urgentCreate.data.report.caseCode;
  assert.match(urgentCaseCode, /^CASE-\d{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4,8}$/);

  // Đọc chunk từ SSE stream để xác nhận event urgent_report được phát tức thì với caseCode!
  let collectedAlertText = '';
  for (let i = 0; i < 4; i += 1) {
    const chunk = await reader.read();
    collectedAlertText += decoder.decode(chunk.value || new Uint8Array());
    if (collectedAlertText.includes('urgent_report')) break;
  }
  assert.match(collectedAlertText, /event: urgent_report/);
  assert.match(collectedAlertText, new RegExp(urgentCaseCode));
  assert.doesNotMatch(collectedAlertText, new RegExp(urgentCreate.data.report.tokenId));
  await reader.cancel().catch(() => {});
  sseAbort.abort();

  // 5. COUNSELOR xem Dashboard, lọc mức 3, trả lời học sinh -> status tự chuyển pending -> in_progress
  const dash = await ctx.request('/api/counselor/dashboard', { headers: counselorHeaders });
  assert.equal(dash.status, 200);
  assert.deepEqual(
    dash.data.reports.map((r) => r.riskLevel),
    [3, 1]
  );
  assert.equal(dash.data.analytics.urgentActiveCount, 1);
  assert.deepEqual(dash.data.analytics.byRisk, { 1: 1, 2: 0, 3: 1 });
  assert.equal(dash.data.reports[0].tokenId, undefined);

  const filterLevel3 = await ctx.request('/api/counselor/dashboard?riskLevel=3', {
    headers: counselorHeaders,
  });
  assert.equal(filterLevel3.data.reports.length, 1);
  assert.equal(filterLevel3.data.reports[0].caseCode, urgentCaseCode);
  assert.equal(filterLevel3.data.reports[0].tokenId, undefined);

  const detailCheck = await ctx.request(`/api/counselor/reports/${urgentCaseCode}`, {
    headers: counselorHeaders,
  });
  assert.equal(detailCheck.status, 200);
  assert.equal(detailCheck.data.report.caseCode, urgentCaseCode);
  assert.equal(detailCheck.data.report.tokenId, undefined);

  const counselorReply = await ctx.request(`/api/counselor/reports/${urgentCaseCode}/messages`, {
    method: 'POST',
    headers: counselorHeaders,
    body: { content: 'Cô Lan đã tiếp nhận ca khẩn cấp, em giữ nguyên bằng chứng và gọi cho cô ngay nhé.' },
  });
  assert.equal(counselorReply.status, 201);
  assert.equal(counselorReply.data.status, 'IN_PROGRESS');
  assert.equal(counselorReply.data.message.senderRole, 'COUNSELOR');

  // 6. SUPER_ADMIN khóa tài khoản COUNSELOR -> SSE stream nhận account_revoked và COUNSELOR bị chặn ngay cả khi giữ JWT cũ
  const revokeAbort = new AbortController();
  const counselorStreamRes = await fetch(`${ctx.baseUrl}/api/counselor/alerts/stream`, {
    headers: counselorHeaders,
    signal: revokeAbort.signal,
  });
  assert.equal(counselorStreamRes.status, 200);
  const revokeReader = counselorStreamRes.body.getReader();
  await revokeReader.read(); // connected event

  const lockRes = await ctx.request(`/api/admin/users/${counselorId}`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: { isActive: false },
  });
  assert.equal(lockRes.status, 200);
  assert.equal(lockRes.data.user.isActive, false);

  const revokeChunk = await revokeReader.read();
  assert.match(new TextDecoder().decode(revokeChunk.value || new Uint8Array()), /event: account_revoked/);
  await revokeReader.cancel().catch(() => {});
  revokeAbort.abort();

  const blockedAfterLock = await ctx.request('/api/counselor/dashboard', {
    headers: counselorHeaders,
  });
  assert.equal(blockedAfterLock.status, 403);
  assert.equal(blockedAfterLock.data.code, 'ACCOUNT_LOCKED');

  // 7. SUPER_ADMIN đổi mật khẩu & xóa tài khoản test
  const resetRes = await ctx.request(`/api/admin/users/${counselorId}/password`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: { password: 'NewPassword@456' },
  });
  assert.equal(resetRes.status, 200);

  const delRes = await ctx.request(`/api/admin/users/${counselorId}`, {
    method: 'DELETE',
    headers: adminHeaders,
  });
  assert.equal(delRes.status, 200);
});

test('Fallback when all GEMINI_API_KEYS are missing or exhausted never crashes student report or 24/7 chat', async (t) => {
  const ctx = await startTestServer({
    geminiApiKeys: '',
    useDefaultAiRunner: true,
  });
  t.after(() => ctx.close());

  const reportRes = await ctx.request('/api/reports', {
    method: 'POST',
    body: { text: 'Bạn kia dọa đánh hội đồng và tống tiền tung ảnh nóng của mình.' },
  });
  assert.equal(reportRes.status, 201);
  assert.equal(reportRes.data.usedFallback, true);
  assert.equal(reportRes.data.report.riskLevel, 3);
  assert.equal(reportRes.data.report.urgentAlert, true);

  const chatRes = await ctx.request('/api/chat', {
    method: 'POST',
    body: { message: 'Mình muốn chết vì bị bạn bè cô lập và nói xấu' },
  });
  assert.equal(chatRes.status, 200);
  assert.equal(chatRes.data.usedFallback, true);
  assert.match(chatRes.data.reply, /111/);
});

test('Edge cases: parseImageDataUrl, /api/analyze strict checks, static assets, RBAC last-admin & cookie logout', async (t) => {
  const parsed = parseImageDataUrl(
    'data:image/jpg;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
  );
  assert.equal(parsed.mimeType, 'image/jpeg');
  assert.throws(
    () => parseImageDataUrl('data:text/plain;base64,SGVsbG8='),
    (err) => err.status === 400
  );

  const ctx = await startTestServer({
    geminiApiKeys: '',
    useDefaultAiRunner: true,
    adminUser: 'admin',
    adminPass: 'RootAdmin@2026',
  });
  t.after(() => ctx.close());

  // Kiểm tra đầy đủ tài nguyên tĩnh & vendor offline
  for (const assetPath of [
    '/common.js',
    '/student.js',
    '/admin.js',
    '/tailwind.css',
    '/styles.css',
    '/logo.svg',
    '/favicon.svg',
    '/vendor/chart.umd.min.js',
    '/vendor/lucide.min.js',
    '/counselor',
  ]) {
    const assetRes = await ctx.request(assetPath);
    assert.equal(assetRes.status, 200, `Asset ${assetPath} must return 200`);
  }

  // Kiểm tra /api/analyze chặn rỗng, chặn ảnh lỗi, từ chối header override & báo lỗi 503 khi thiếu key
  const emptyAnalyze = await ctx.request('/api/analyze', { method: 'POST', body: { text: '   ' } });
  assert.equal(emptyAnalyze.status, 400);
  assert.equal(emptyAnalyze.data.code, 'EMPTY_INPUT');

  const badImg = await ctx.request('/api/analyze', {
    method: 'POST',
    body: { imageDataUrl: 'invalid-url' },
  });
  assert.equal(badImg.status, 400);
  assert.equal(badImg.data.code, 'INVALID_IMAGE');

  const missingKeyAnalyze = await ctx.request('/api/analyze', {
    method: 'POST',
    headers: { 'x-gemini-api-key': 'AIza-client-override-must-be-ignored' },
    body: { text: 'Kiểm tra từ chối override key từ client' },
  });
  assert.equal(missingKeyAnalyze.status, 503);
  assert.equal(missingKeyAnalyze.data.code, 'MISSING_API_KEY');

  // Kiểm tra seed mặc định idempotent & bảo vệ không cho tự khóa / xóa SUPER_ADMIN cuối cùng
  const secondSeed = await ctx.db.seedDefaultSuperAdmin({
    username: 'other',
    password: 'Password@123',
  });
  assert.equal(secondSeed.seeded, false);

  const loginRes = await ctx.request('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'RootAdmin@2026' },
  });
  assert.equal(loginRes.status, 200);
  const cookieHeader = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  assert.match(cookieHeader, /^safeschool_token=/);

  const meWithCookie = await ctx.request('/api/auth/me', {
    headers: { cookie: cookieHeader },
  });
  assert.equal(meWithCookie.status, 200);
  assert.equal(meWithCookie.data.user.username, 'admin');
  const adminId = meWithCookie.data.user.id;

  const selfLock = await ctx.request(`/api/admin/users/${adminId}`, {
    method: 'PATCH',
    headers: { cookie: cookieHeader },
    body: { isActive: false },
  });
  assert.equal(selfLock.status, 400);
  assert.equal(selfLock.data.code, 'SELF_LOCK_FORBIDDEN');

  const demoteLastAdmin = await ctx.request(`/api/admin/users/${adminId}`, {
    method: 'PATCH',
    headers: { cookie: cookieHeader },
    body: { role: 'COUNSELOR' },
  });
  assert.equal(demoteLastAdmin.status, 400);
  assert.equal(demoteLastAdmin.data.code, 'LAST_ADMIN_PROTECTION');

  const selfDelete = await ctx.request(`/api/admin/users/${adminId}`, {
    method: 'DELETE',
    headers: { cookie: cookieHeader },
  });
  assert.equal(selfDelete.status, 400);
  assert.equal(selfDelete.data.code, 'SELF_DELETE_FORBIDDEN');

  const logoutRes = await ctx.request('/api/auth/logout', { method: 'POST' });
  assert.equal(logoutRes.status, 200);
  assert.match(logoutRes.headers.get('set-cookie') || '', /safeschool_token=;/);
});

test('Regression: visually similar chat screenshots with different OCR text & studentNote must NOT collide in dedup', async (t) => {
  const ocrService = createOcrService({ enabled: true });

  const makeChatScreenshot = (line1, line2) =>
    Buffer.from(
      `<svg width="420" height="600" xmlns="http://www.w3.org/2000/svg">
        <rect width="100%" height="100%" fill="#0f172a"/>
        <rect x="0" y="0" width="420" height="56" fill="#1e293b"/>
        <text x="20" y="35" font-family="Arial, sans-serif" font-size="20" fill="#ffffff">Nhom lop 11A</text>
        <rect x="20" y="90" width="360" height="100" rx="16" fill="#334155"/>
        <text x="35" y="130" font-family="Arial, sans-serif" font-size="20" fill="#ffffff">${line1}</text>
        <text x="35" y="165" font-family="Arial, sans-serif" font-size="20" fill="#ffffff">${line2}</text>
        <rect x="0" y="540" width="420" height="60" fill="#1e293b"/>
      </svg>`
    );

  const img1 = await sharp(
    makeChatScreenshot('Chieu nay di uong tra sua nha em', 'Chuc em thi tot mon toan nha')
  )
    .png()
    .toBuffer();
  const img2 = await sharp(
    makeChatScreenshot('Chieu nay tao chan danh may nha', 'Tao se giet may neu bao thay')
  )
    .png()
    .toBuffer();

  // Xác minh 2 ảnh này thực sự có dHash gần nhau (<= 6 bit)
  const h1 = await computeImageDHash(img1);
  const h2 = await computeImageDHash(img2);
  assert.ok(hammingDistanceHex(h1, h2) <= 6, 'Test fixture screenshots should share structural dHash');

  const ctx = await startTestServer({
    ocrService,
    aiRunner: {
      async analyze(payload) {
        ctx.capturedCalls.analyze.push(payload);
        const combined = `${payload.text || ''}\n${payload.ocrText || ''}`.toLowerCase();
        if (combined.includes('giet') || combined.includes('danh') || combined.includes('tự tử')) {
          return makeAnalysisStub({ risk_level: 3, category: 'Đe dọa bạo lực / Tống tiền' });
        }
        return makeAnalysisStub({ risk_level: 1, category: 'Bình thường / Không có dấu hiệu bắt nạt' });
      },
      async chat(payload) {
        ctx.capturedCalls.chat.push(payload);
        return { reply: 'Đã nắm ngữ cảnh hồ sơ để tư vấn.', interactionId: 'int-ctx-1' };
      },
    },
  });
  t.after(() => ctx.close());

  const r1 = await ctx.request('/api/reports', {
    method: 'POST',
    body: { imageDataUrl: `data:image/png;base64,${img1.toString('base64')}` },
  });
  assert.equal(r1.status, 201);
  assert.equal(r1.data.report.riskLevel, 1);

  const r2 = await ctx.request('/api/reports', {
    method: 'POST',
    body: { imageDataUrl: `data:image/png;base64,${img2.toString('base64')}` },
  });
  assert.equal(r2.status, 201);
  assert.equal(r2.data.deduplication.isDuplicate, false);
  assert.equal(r2.data.report.riskLevel, 3);
  assert.equal(ctx.capturedCalls.analyze.length, 2);

  // Kiểm tra studentNote khác nhau với cùng textContent không bị gộp trùng lặp
  await ctx.request('/api/reports', {
    method: 'POST',
    body: { text: 'Bạn cùng lớp nói xấu em trên mạng', student_note: 'Mọi chuyện nhẹ nhàng thôi' },
  });
  const r4 = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      text: 'Bạn cùng lớp nói xấu em trên mạng',
      student_note: 'Nhưng hôm nay bạn dọa giết em và em muốn tự tử',
    },
  });
  assert.equal(r4.status, 201);
  assert.equal(r4.data.deduplication.isDuplicate, false);
  assert.equal(r4.data.report.riskLevel, 3);

  // Kiểm tra askAi: true trong ticket gửi kèm ngữ cảnh hồ sơ vào history
  const msgWithAi = await ctx.request(`/api/reports/${r2.data.report.tokenId}/messages`, {
    method: 'POST',
    body: { content: 'Em sợ quá giờ làm sao ạ?', askAi: true },
  });
  assert.equal(msgWithAi.status, 201);
  assert.ok(ctx.capturedCalls.chat.length >= 1);
  const lastChatCall = ctx.capturedCalls.chat[ctx.capturedCalls.chat.length - 1];
  assert.ok(Array.isArray(lastChatCall.history) && lastChatCall.history.length >= 1);
  assert.match(lastChatCall.history[0].text, new RegExp(r2.data.report.caseCode));
});

test('Regression: transparent PNG OCR does not invert to dark mode, cross-key chat 403 falls back cleanly, and cookie Secure matches HTTPS', async (t) => {
  // 1. Transparent RGBA PNG (black text on transparent background) must NOT trigger darkModeInverted
  const transparentSvg = Buffer.from(
    `<svg width="640" height="160" xmlns="http://www.w3.org/2000/svg">
      <text x="20" y="90" font-family="Arial, sans-serif" font-size="36" fill="#000000">Dung bat nat ban be</text>
    </svg>`
  );
  const transparentPng = await sharp(transparentSvg).png().toBuffer();
  const prep = await preprocessImageForOcr(transparentPng);
  assert.equal(prep.darkModeInverted, false);
  const ocrSvc = createOcrService({ enabled: true });
  t.after(() => ocrSvc.terminate());
  const ocrOut = await ocrSvc.extractText(transparentPng);
  assert.equal(ocrOut.darkModeInverted, false);
  assert.match(ocrOut.text, /bat nat/i);

  // 2. Cross-key previousInteractionId 403 fallback does NOT cooldown a valid key
  const pool = createApiKeyPool('Key1;Key2');
  const seenPrevFlags = [];
  const runner = createGeminiAiRunner({
    apiKeyPool: pool,
    model: 'gemini-3.5-flash-lite',
    clientFactory: (apiKey) => ({
      interactions: {
        async create(params) {
          seenPrevFlags.push({ apiKey, hasPrev: Boolean(params.previous_interaction_id) });
          if (apiKey === 'Key1') {
            const err = new Error('RESOURCE_EXHAUSTED');
            err.status = 429;
            throw err;
          }
          if (params.previous_interaction_id) {
            const err = new Error('PERMISSION_DENIED on previous_interaction_id');
            err.status = 403;
            throw err;
          }
          if (params.stream) {
            return (async function* () {
              yield { event_type: 'step.delta', delta: { type: 'text', text: 'Tra loi thanh cong ' } };
              yield { event_type: 'step.delta', delta: { type: 'text', text: 'qua history fallback' } };
              yield { event_type: 'interaction.completed', interaction: { id: 'int-k2-stream' } };
            })();
          }
          return { output_text: 'Tra loi thanh cong qua history fallback', id: 'int-k2-1' };
        },
      },
    }),
  });
  const chatOk = await runner.chat({
    message: 'Em can ho tro',
    previousInteractionId: 'int-from-key1',
    history: [{ role: 'user', text: 'Truoc do em bi treu choc' }],
  });
  assert.equal(chatOk.reply, 'Tra loi thanh cong qua history fallback');
  assert.equal(pool.getPoolStatus().coolingDownKeys, 1);
  assert.deepEqual(seenPrevFlags, [
    { apiKey: 'Key1', hasPrev: true },
    { apiKey: 'Key2', hasPrev: true },
    { apiKey: 'Key2', hasPrev: false },
  ]);

  // Verify chatStream also falls back cleanly on 403 previous_interaction_id
  const streamChunks = [];
  const chatStreamOk = await runner.chatStream({
    message: 'Stream fallback check',
    previousInteractionId: 'int-from-key1',
    history: [{ role: 'user', text: 'Context' }],
    onDelta: (d) => streamChunks.push(d),
  });
  assert.equal(chatStreamOk.reply, 'Tra loi thanh cong qua history fallback');
  assert.equal(pool.getPoolStatus().coolingDownKeys, 1);

  // 3. NODE_ENV=production over HTTP vs HTTPS cookie Secure flag
  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  t.after(() => {
    process.env.NODE_ENV = prevNodeEnv;
  });
  const ctx = await startTestServer({ adminUser: 'admin', adminPass: 'RootPass@2026' });
  t.after(() => ctx.close());

  const httpLogin = await ctx.request('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'RootPass@2026' },
  });
  assert.equal(httpLogin.status, 200);
  const httpCookie = httpLogin.headers.get('set-cookie') || '';
  assert.doesNotMatch(httpCookie, /;\s*Secure/i);

  const httpsLogin = await ctx.request('/api/auth/login', {
    method: 'POST',
    headers: { 'x-forwarded-proto': 'https' },
    body: { username: 'admin', password: 'RootPass@2026' },
  });
  assert.equal(httpsLogin.status, 200);
  const httpsCookie = httpsLogin.headers.get('set-cookie') || '';
  assert.match(httpsCookie, /;\s*Secure/i);
});

test('Regression: 2-way deduplication with student_note (non-empty <-> empty, intervening reports, /api/tickets, IMAGE_EXACT & dedup.js fallback)', async (t) => {
  // 1. Unit check: findDuplicateContent fallback (no stored contentTokens) includes studentNote alongside textContent & ocrText
  const fallbackRecent = [
    {
      caseCode: 'CASE-2026-FB2345',
      textContent: 'Nhóm chat lớp bình luận trêu chọc mình hơi quá trớn hôm qua',
      studentNote: 'Nhưng hôm nay bạn đó dọa đánh hội đồng và em muốn tự tử',
      ocrText: 'Mày coi chừng đó',
      contentHash: 'different-hash-to-force-similarity-check',
      contentTokens: [],
    },
  ];
  const fallbackNoNote = findDuplicateContent({
    combinedText: 'Nhóm chat lớp bình luận trêu chọc mình hơi quá trớn hôm qua\nMày coi chừng đó',
    studentNote: '',
    recentReports: fallbackRecent,
  });
  assert.equal(fallbackNoNote, null);

  const fallbackWithNote = findDuplicateContent({
    combinedText:
      'Nhóm chat lớp bình luận trêu chọc mình hơi quá trớn hôm qua\nNhưng hôm nay bạn đó dọa đánh hội đồng và em muốn tự tử\nMày coi chừng đó',
    studentNote: 'Nhưng hôm nay bạn đó dọa đánh hội đồng và em muốn tự tử',
    recentReports: fallbackRecent,
  });
  assert.equal(fallbackWithNote?.reason, 'TEXT_SIMILAR');

  // 2. Integration checks with long text (would exceed Jaccard/Cosine threshold if studentNote were ignored)
  const ocrService = createOcrService({ enabled: false });
  const ctx = await startTestServer({
    ocrService,
    aiRunner: {
      async analyze(payload) {
        ctx.capturedCalls.analyze.push(payload);
        const combined = `${payload.text || ''}\n${payload.ocrText || ''}`.toLowerCase();
        if (combined.includes('tự tử') || combined.includes('dọa giết')) {
          return makeAnalysisStub({ risk_level: 3, category: 'Nguy cơ tự hại / Khủng hoảng tâm lý' });
        }
        return makeAnalysisStub({ risk_level: 1, category: 'Trêu chọc / Hiểu lầm nhẹ cần theo dõi' });
      },
    },
  });
  t.after(() => ctx.close());

  const longSharedText =
    'Hôm qua trong nhóm chat của lớp có mấy bạn nói chuyện trêu đùa hơi quá trớn về bài kiểm tra toán khiến em hơi ngại với mọi người trong lớp';

  // Báo cáo 1: text dài + student_note Mức 3
  const r1 = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      text: longSharedText,
      student_note: 'Em muốn tự tử',
    },
  });
  assert.equal(r1.status, 201);
  assert.equal(r1.data.report.riskLevel, 3);
  assert.equal(ctx.capturedCalls.analyze.length, 1);

  // Báo cáo 2 (chiều ngược lại): cùng text dài nhưng student_note rỗng -> KHÔNG được trùng lặp hay thừa hưởng Mức 3!
  const r2 = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      text: longSharedText,
      student_note: '',
    },
  });
  assert.equal(r2.status, 201);
  assert.equal(r2.data.deduplication.isDuplicate, false);
  assert.equal(r2.data.report.riskLevel, 1);
  assert.equal(ctx.capturedCalls.analyze.length, 2);

  // Báo cáo 3: lặp lại đúng (text, student_note) của Báo cáo 1 sau khi Báo cáo 2 chen giữa -> khớp đúng Báo cáo 1
  const r3 = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      text: `  ${longSharedText}!  `,
      student_note: 'em muốn tự tử',
    },
  });
  assert.equal(r3.status, 201);
  assert.equal(r3.data.deduplication.isDuplicate, true);
  assert.equal(r3.data.deduplication.duplicateOfCaseCode, r1.data.report.caseCode);
  assert.equal(r3.data.report.riskLevel, 3);
  assert.equal(ctx.capturedCalls.analyze.length, 2);

  // Báo cáo 4: biến thể gần giống text của Báo cáo 2 (TEXT_SIMILAR) với student_note="" vẫn khớp đúng Báo cáo 2 bất chấp Báo cáo 3 chen giữa
  const r4 = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      text: `${longSharedText} nữa ạ`,
      student_note: '',
    },
  });
  assert.equal(r4.status, 201);
  assert.equal(r4.data.deduplication.isDuplicate, true);
  assert.equal(r4.data.deduplication.reason, 'TEXT_SIMILAR');
  assert.equal(r4.data.deduplication.duplicateOfCaseCode, r2.data.report.caseCode);
  assert.equal(r4.data.report.riskLevel, 1);
  assert.equal(ctx.capturedCalls.analyze.length, 2);

  // Báo cáo 5: lặp lại đúng (text, student_note="") của Báo cáo 2 sau khi Báo cáo 3 và 4 chen giữa -> khớp TEXT_EXACT đúng Báo cáo 2
  const r5 = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      text: longSharedText,
      student_note: '',
    },
  });
  assert.equal(r5.status, 201);
  assert.equal(r5.data.deduplication.isDuplicate, true);
  assert.equal(r5.data.deduplication.reason, 'TEXT_EXACT');
  assert.equal(r5.data.deduplication.duplicateOfCaseCode, r2.data.report.caseCode);
  assert.equal(r5.data.report.riskLevel, 1);
  assert.equal(ctx.capturedCalls.analyze.length, 2);

  // 3. POST /api/tickets cũng lưu contentHash/contentTokens gồm cả student_note
  const ticketText = 'Nhóm chat lớp 12C gửi đường link bêu xấu tên bạn trong trường hôm thứ hai';
  const ticketA = await ctx.request('/api/tickets', {
    method: 'POST',
    body: {
      grade_level: '12',
      reported_text: ticketText,
      student_note: 'Bạn còn dọa giết em ngoài cổng trường',
      analysis: makeAnalysisStub({ risk_level: 3, category: 'Đe dọa bạo lực / Tống tiền' }),
    },
  });
  assert.equal(ticketA.status, 201);

  const afterTicketEmptyNote = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      text: ticketText,
      student_note: '',
    },
  });
  assert.equal(afterTicketEmptyNote.status, 201);
  assert.equal(afterTicketEmptyNote.data.deduplication.isDuplicate, false);
  assert.equal(afterTicketEmptyNote.data.report.riskLevel, 1);
  assert.equal(ctx.capturedCalls.analyze.length, 3);

  const afterTicketSameNote = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      text: ticketText,
      student_note: 'Bạn còn dọa giết em ngoài cổng trường',
    },
  });
  assert.equal(afterTicketSameNote.status, 201);
  assert.equal(afterTicketSameNote.data.deduplication.isDuplicate, true);
  assert.equal(afterTicketSameNote.data.deduplication.duplicateOfCaseCode, ticketA.data.report.caseCode);
  assert.equal(ctx.capturedCalls.analyze.length, 3);

  // 4. IMAGE_EXACT với student_note Mức 3 theo sau bởi cùng ảnh + student_note rỗng KHÔNG thừa hưởng Mức 3
  const exactImgSvg = Buffer.from(
    '<svg width="320" height="120" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="#ffffff"/><rect x="16" y="16" width="288" height="88" rx="8" fill="#f1f5f9" stroke="#0f172a" stroke-width="2"/><text x="28" y="54" font-family="Arial, sans-serif" font-size="20" font-weight="bold" fill="#0f172a">Bang chung chup man hinh</text><text x="28" y="86" font-family="Arial, sans-serif" font-size="16" fill="#0f766e">SafeSchool AI Quality Gate OK</text></svg>'
  );
  const exactPngDataUrl = `data:image/png;base64,${(await sharp(exactImgSvg).png().toBuffer()).toString('base64')}`;

  const imgR1 = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      imageDataUrl: exactPngDataUrl,
      student_note: 'Bạn dọa giết em trong tin nhắn này',
    },
  });
  assert.equal(imgR1.status, 201);
  assert.equal(imgR1.data.report.riskLevel, 3);
  assert.equal(ctx.capturedCalls.analyze.length, 4);

  const imgR2 = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      imageDataUrl: exactPngDataUrl,
      student_note: '',
    },
  });
  assert.equal(imgR2.status, 201);
  assert.equal(imgR2.data.deduplication.isDuplicate, false);
  assert.equal(imgR2.data.ocrMeta.fromCache, true);
  assert.equal(imgR2.data.report.riskLevel, 1);
  assert.equal(ctx.capturedCalls.analyze.length, 5);

  const imgR3 = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      imageDataUrl: exactPngDataUrl,
      student_note: 'Bạn dọa giết em trong tin nhắn này',
    },
  });
  assert.equal(imgR3.status, 201);
  assert.equal(imgR3.data.deduplication.isDuplicate, true);
  assert.equal(imgR3.data.deduplication.reason, 'IMAGE_EXACT');
  assert.equal(imgR3.data.deduplication.duplicateOfCaseCode, imgR1.data.report.caseCode);
  assert.equal(ctx.capturedCalls.analyze.length, 5);

  // 5. IMAGE_SIMILAR (ocrText rỗng) với báo cáo khác student_note chen giữa vẫn tìm đúng báo cáo gốc khớp student_note
  const simBaseSvg = Buffer.from(
    '<svg width="400" height="200" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="#ffffff"/><rect x="30" y="30" width="240" height="50" fill="#0f766e"/><rect x="90" y="110" width="250" height="50" fill="#334155"/></svg>'
  );
  const simPngA = await sharp(simBaseSvg).png().toBuffer();
  const simJpgB = await sharp(simBaseSvg).resize(320, 160).jpeg({ quality: 80 }).toBuffer();
  const simJpgC = await sharp(simBaseSvg).jpeg({ quality: 85 }).toBuffer();
  assert.ok(hammingDistanceHex(await computeImageDHash(simPngA), await computeImageDHash(simJpgB)) <= 3);
  assert.ok(hammingDistanceHex(await computeImageDHash(simPngA), await computeImageDHash(simJpgC)) <= 3);

  const simR1 = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      imageDataUrl: `data:image/png;base64,${simPngA.toString('base64')}`,
      student_note: 'Tự tử',
    },
  });
  assert.equal(simR1.status, 201);
  assert.equal(simR1.data.report.riskLevel, 3);
  assert.equal(ctx.capturedCalls.analyze.length, 6);

  const simR2 = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      imageDataUrl: `data:image/jpeg;base64,${simJpgB.toString('base64')}`,
      student_note: '',
    },
  });
  assert.equal(simR2.status, 201);
  assert.equal(simR2.data.deduplication.isDuplicate, false);
  assert.equal(simR2.data.report.riskLevel, 1);
  assert.equal(ctx.capturedCalls.analyze.length, 7);

  const simR3 = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      imageDataUrl: `data:image/jpeg;base64,${simJpgC.toString('base64')}`,
      student_note: 'Tự tử',
    },
  });
  assert.equal(simR3.status, 201);
  assert.equal(simR3.data.deduplication.isDuplicate, true);
  assert.equal(simR3.data.deduplication.reason, 'IMAGE_SIMILAR');
  assert.equal(simR3.data.deduplication.duplicateOfCaseCode, simR1.data.report.caseCode);
  assert.equal(simR3.data.report.riskLevel, 3);
  assert.equal(ctx.capturedCalls.analyze.length, 7);
});

test('MongoDB URI normalizer fixes double/trailing slashes causing Invalid namespace errors without leaking credentials', async () => {
  const mongoose = require('mongoose');
  const { MongoClient } = mongoose.mongo;
  const { connectMongoDatabase, normalizeMongoConnectionConfig } = require('../database');

  // 1. Lỗi điển hình khi copy Atlas URI và thêm /safeschool_ai sau dấu "/" sẵn có -> //safeschool_ai
  const doubleSlash = normalizeMongoConnectionConfig(
    'mongodb+srv://user1:p%2Fss%40word@cluster0.example.mongodb.net//safeschool_ai?retryWrites=true&w=majority&appName=SafeSchoolAI'
  );
  assert.equal(doubleSlash.normalized, true);
  assert.equal(
    doubleSlash.uri,
    'mongodb+srv://user1:p%2Fss%40word@cluster0.example.mongodb.net/safeschool_ai?retryWrites=true&w=majority&appName=SafeSchoolAI'
  );
  assert.equal(doubleSlash.dbName, 'safeschool_ai');

  const client = new MongoClient(doubleSlash.uri);
  assert.equal(client.options.dbName, 'safeschool_ai');
  assert.equal(client.db().collection('reports').namespace, 'safeschool_ai.reports');
  assert.equal(client.db().collection('messages').namespace, 'safeschool_ai.messages');

  // 2. Nhiều dấu "/", dấu "/" cuối, %2F mã hóa, dấu nháy bao ngoài và tiền tố MONGODB_URI=
  const encodedSlash = normalizeMongoConnectionConfig(
    '"MONGODB_URI=mongodb+srv://u:p@cluster0.example.mongodb.net/%2F/safeschool_ai/?retryWrites=true"'
  );
  assert.equal(encodedSlash.normalized, true);
  assert.equal(
    encodedSlash.uri,
    'mongodb+srv://u:p@cluster0.example.mongodb.net/safeschool_ai?retryWrites=true'
  );
  assert.equal(encodedSlash.dbName, 'safeschool_ai');

  // 3. Multi-host replica set & URI chuẩn giữ nguyên trạng thái normalized=false
  const replicaUri = normalizeMongoConnectionConfig(
    'mongodb://u:p@h1:27017,h2:27017//safeschool_ai?replicaSet=rs0'
  );
  assert.equal(replicaUri.normalized, true);
  assert.equal(replicaUri.uri, 'mongodb://u:p@h1:27017,h2:27017/safeschool_ai?replicaSet=rs0');

  const validUri = normalizeMongoConnectionConfig(
    'mongodb+srv://u:p@cluster0.example.mongodb.net/safeschool_ai?retryWrites=true'
  );
  assert.equal(validUri.normalized, false);
  assert.equal(validUri.dbName, 'safeschool_ai');

  // 4. URI chỉ có "//" trước query -> thu về "/"
  const emptyDoubleSlash = normalizeMongoConnectionConfig(
    'mongodb+srv://u:p@cluster0.example.mongodb.net//?retryWrites=true'
  );
  assert.equal(emptyDoubleSlash.normalized, true);
  assert.equal(emptyDoubleSlash.uri, 'mongodb+srv://u:p@cluster0.example.mongodb.net/?retryWrites=true');
  assert.equal(emptyDoubleSlash.dbName, undefined);

  // 5. Hỗ trợ tùy chọn dbName / MONGODB_DB_NAME và từ chối tên DB không hợp lệ mà không làm lộ credentials
  const withExplicitDb = normalizeMongoConnectionConfig(
    'mongodb+srv://u:p@cluster0.example.mongodb.net/?retryWrites=true',
    { dbName: '/safeschool_ai/' }
  );
  assert.equal(withExplicitDb.explicitDbName, 'safeschool_ai');
  assert.equal(withExplicitDb.dbName, 'safeschool_ai');

  assert.throws(
    () => normalizeMongoConnectionConfig('https://secretuser:secretpass@example.com/safeschool_ai'),
    (err) => {
      assert.match(err.message, /mongodb:\/\//);
      assert.equal(err.message.includes('secretpass'), false);
      return true;
    }
  );

  await assert.rejects(
    () =>
      connectMongoDatabase(
        'mongodb+srv://secretuser:secretpass@cluster0.example.mongodb.net/bad/db?retryWrites=true'
      ),
    (err) => {
      assert.match(err.message, /bad\/db/);
      assert.equal(err.message.includes('secretuser'), false);
      assert.equal(err.message.includes('secretpass'), false);
      return true;
    }
  );
});
