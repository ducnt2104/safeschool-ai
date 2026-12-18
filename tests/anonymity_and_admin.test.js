'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const vm = require('node:vm');
const sharp = require('sharp');

const { createApp } = require('../server');
const { createMemoryDatabase } = require('../database');
const { ReportModel, MessageModel, AuditLogModel } = require('../src/db/models');
const nativeCore = require('../src/services/nativeCore');
const cryptoVault = require('../src/services/cryptoVault');
const { createApiKeyPool } = require('../src/services/apiKeyPool');
const { ALLOWED_CASE_TAGS } = require('../src/services/replyTemplates');

const TOKEN_FORMAT_RE =
  /^SS-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}(?:-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}){4}$/;
const CASE_CODE_FORMAT_RE = /^CASE-\d{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4,8}$/;
const GCM_CIPHERTEXT_RE = /^enc:v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function injectPngTextChunk(pngBuffer, keyword, text) {
  const iendPos = pngBuffer.lastIndexOf(Buffer.from('IEND', 'ascii'));
  assert.ok(iendPos >= 12, 'Expected IEND chunk in PNG');
  const iendChunkStart = iendPos - 4;
  const textData = Buffer.concat([
    Buffer.from(keyword, 'latin1'),
    Buffer.from([0]),
    Buffer.from(text, 'latin1'),
  ]);
  const chunk = makePngChunk('tEXt', textData);
  return Buffer.concat([
    pngBuffer.subarray(0, iendChunkStart),
    chunk,
    pngBuffer.subarray(iendChunkStart),
  ]);
}

async function createCrispScreenshot(format = 'png') {
  const svg = Buffer.from(
    `<svg width="640" height="220" xmlns="http://www.w3.org/2000/svg">
      <rect width="100%" height="100%" fill="#ffffff"/>
      <rect x="24" y="24" width="592" height="172" rx="12" fill="#f1f5f9" stroke="#0f172a" stroke-width="3"/>
      <text x="44" y="88" font-family="Arial, sans-serif" font-size="26" font-weight="bold" fill="#0f172a">Bang chung tin nhan quay roi</text>
      <text x="44" y="142" font-family="Arial, sans-serif" font-size="22" fill="#0f766e">SafeSchool AI Zero-Trace</text>
    </svg>`
  );
  if (format === 'jpeg') {
    return sharp(svg).jpeg({ quality: 92 }).toBuffer();
  }
  return sharp(svg).png().toBuffer();
}

function makeAnalysisStub(overrides = {}) {
  return {
    risk_level: 2,
    is_off_topic: false,
    suspected_injection: false,
    summary: 'Phát hiện hành vi công kích và cô lập trong nhóm học đường.',
    reply: 'Thầy cô và SafeSchool AI luôn đồng hành bảo vệ em.',
    category: 'Cô lập tập thể',
    confidence_score: 93,
    evidence_excerpt: 'Bình luận tẩy chay và chế giễu trong nhóm lớp.',
    detected_signals: 'Ngôn từ xúc phạm lặp lại và kêu gọi cô lập.',
    legal_psych_impact: 'Vi phạm Luật An ninh mạng 2018 và QĐ 874/QĐ-BTTTT.',
    psychological_first_aid: 'Em hoàn toàn không có lỗi; thầy cô sẽ hỗ trợ em ngay.',
    actionable_steps: [
      'Lưu giữ bằng chứng ảnh chụp màn hình.',
      'Chặn và báo cáo tài khoản công kích.',
      'Theo dõi phản hồi qua Mã Bí Mật đã cấp.',
    ],
    ...overrides,
  };
}

async function startTestServer(options = {}) {
  const tokenPepper = options.tokenPepper || crypto.randomBytes(32).toString('hex');
  const dataEncryptionKey = options.dataEncryptionKey || crypto.randomBytes(32).toString('hex');
  const db = options.db || createMemoryDatabase({ dataEncryptionKey });

  if (options.seedAdmin !== false) {
    await db.seedDefaultSuperAdmin({
      username: options.adminUser || 'admin',
      password: options.adminPass || 'SuperAdmin@2026!',
      fullName: 'Tổ trưởng Tổ tư vấn',
    });
  }

  const defaultAiRunner = options.aiRunner || {
    async analyze() {
      return makeAnalysisStub(options.stubOverrides);
    },
    async analyzeStream({ onPartial }) {
      const res = makeAnalysisStub(options.stubOverrides);
      if (typeof onPartial === 'function') {
        onPartial({ risk_level: res.risk_level, category: res.category });
      }
      return res;
    },
    async chat() {
      return {
        reply: 'Em hãy giữ bình tĩnh và lưu lại đầy đủ bằng chứng nhé.',
        is_off_topic: false,
        guarded: false,
        interactionId: 'int-anon-1',
      };
    },
    async chatStream({ onDelta }) {
      const txt = 'Em hãy giữ bình tĩnh và lưu lại đầy đủ bằng chứng nhé.';
      if (typeof onDelta === 'function') onDelta(txt);
      return {
        reply: txt,
        is_off_topic: false,
        guarded: false,
        interactionId: 'int-anon-stream-1',
      };
    },
  };

  const { app, ocrService, apiKeyPool, localGuard } = createApp({
    db,
    jwtSecret: options.jwtSecret || 'test-jwt-secret-key-at-least-32-chars-long',
    tokenPepper,
    dataEncryptionKey,
    geminiApiKeys: options.geminiApiKeys ?? 'AIzaSyTestKeyAlpha1234;AIzaSyTestKeyBeta5678',
    geminiModel: options.geminiModel ?? 'gemini-3.5-flash-lite',
    ocrEnabled: options.ocrEnabled ?? false,
    aiRunner: defaultAiRunner,
    loginRateLimit: options.loginRateLimit,
    lookupRateLimit: options.lookupRateLimit,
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
    const data = contentType.includes('application/json') ? await res.json() : await res.text();
    return { status: res.status, headers: res.headers, data };
  }

  async function close() {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await ocrService?.terminate?.();
    await db.close();
  }

  return {
    baseUrl,
    db,
    ocrService,
    apiKeyPool,
    localGuard,
    tokenPepper,
    dataEncryptionKey,
    request,
    close,
  };
}

// =====================================================================
// TEST 1: ANONYMITY, CSPRNG TOKEN & AES-256-GCM ENCRYPTION AT REST
// =====================================================================
test('Anonymity & Encryption: 100-bit CSPRNG token, zero plaintext tokenId in DB, AES-256-GCM encryption at rest', async (t) => {
  assert.equal(nativeCore.isNativeLoaded(), true);

  // 1. Verify CSPRNG tokens (Rust native & cryptoVault): 200 unique, no ambiguous 0/O/1/I/L
  const tokenSet = new Set();
  for (let i = 0; i < 100; i += 1) {
    const rustTok = nativeCore.generateSecureTokenNative(5, 4);
    const vaultTok = cryptoVault.generateCryptographicToken();
    assert.match(rustTok, TOKEN_FORMAT_RE);
    assert.match(vaultTok, TOKEN_FORMAT_RE);
    assert.doesNotMatch(rustTok.slice(3), /[0O1IL]/);
    assert.doesNotMatch(vaultTok.slice(3), /[0O1IL]/);
    tokenSet.add(rustTok);
    tokenSet.add(vaultTok);
  }
  assert.equal(tokenSet.size, 200);

  // Canonicalization & AES-256-GCM AAD verification
  assert.equal(
    cryptoVault.canonicalizeToken('  ss 7k9m 2p4x 8q3w 5v6r 9n2b '),
    'SS-7K9M-2P4X-8Q3W-5V6R-9N2B'
  );
  assert.equal(cryptoVault.canonicalizeToken('SS-0OIL-2P4X-8Q3W-5V6R-9N2B'), null);

  const testDek = cryptoVault.resolveDataEncryptionKey(crypto.randomBytes(32).toString('hex'));
  const encSample = cryptoVault.encryptText('Bí mật học sinh', testDek, 'CASE-2026-ABCD23');
  assert.match(encSample, GCM_CIPHERTEXT_RE);
  assert.equal(cryptoVault.decryptText(encSample, testDek, 'CASE-2026-ABCD23'), 'Bí mật học sinh');
  assert.throws(() => cryptoVault.decryptText(encSample, testDek, 'CASE-2026-WRONG9'));

  // 2. End-to-end DB storage inspection (with OCR enabled so ocrText is also encrypted at rest)
  const ctx = await startTestServer({ ocrEnabled: true });
  t.after(() => ctx.close());

  const crispPng = await createCrispScreenshot('png');
  const sensitiveText = 'Các bạn lớp 11B lập nhóm bôi nhọ và đe dọa em suốt tuần qua.';
  const sensitiveNote = 'Em rất lo sợ khi đến lớp vào sáng mai.';

  const createRes = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      grade_level: '11',
      text: sensitiveText,
      student_note: sensitiveNote,
      pin: '246810',
      imageDataUrl: `data:image/png;base64,${crispPng.toString('base64')}`,
    },
  });
  assert.equal(createRes.status, 201);
  assert.ok(createRes.data.oneTimeWarning);
  const { tokenId, caseCode, hasPin } = createRes.data.report;
  assert.match(tokenId, TOKEN_FORMAT_RE);
  assert.match(caseCode, CASE_CODE_FORMAT_RE);
  assert.equal(hasPin, true);

  // Admin logs in and posts both a counselor message and an internal note
  const adminLogin = await ctx.request('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'SuperAdmin@2026!' },
  });
  assert.equal(adminLogin.status, 200);
  const adminHeaders = { authorization: `Bearer ${adminLogin.data.token}` };

  const noteSecret = 'Ghi chú nội bộ nhạy cảm: cần trao đổi riêng với GVCN.';
  const noteRes = await ctx.request(`/api/counselor/reports/${caseCode}/notes`, {
    method: 'POST',
    headers: adminHeaders,
    body: { content: noteSecret },
  });
  assert.equal(noteRes.status, 201);

  const counselorMsgSecret = 'Cô đã tiếp nhận hồ sơ, em cứ yên tâm nhé.';
  const msgRes = await ctx.request(`/api/counselor/reports/${caseCode}/messages`, {
    method: 'POST',
    headers: adminHeaders,
    body: { content: counselorMsgSecret },
  });
  assert.equal(msgRes.status, 201);

  // Direct inspection of raw stored documents in DB
  const rawReport = await ctx.db._inspectRawReport(caseCode);
  const rawMessages = await ctx.db._inspectRawMessages(caseCode);

  assert.ok(rawReport);
  assert.equal(rawReport.tokenId, undefined, 'Plaintext tokenId must NEVER be stored in DB');
  assert.match(rawReport.tokenHash, /^[0-9a-f]{64}$/);
  assert.equal(
    rawReport.tokenHash,
    cryptoVault.computeTokenHash(tokenId, ctx.tokenPepper),
    'Stored tokenHash must match HMAC-SHA256(pepper, canonicalToken)'
  );
  assert.ok(rawReport.pinHash && rawReport.pinHash !== '246810');
  assert.doesNotMatch(JSON.stringify(rawReport), new RegExp(tokenId));

  // Verify AES-256-GCM ciphertext on all sensitive fields (NO plaintext leakage)
  for (const field of [
    'textContent',
    'ocrText',
    'studentNote',
    'evidenceImage',
    'evidenceExcerpt',
    'detectedSignals',
    'legalPsychImpact',
    'psychologicalFirstAid',
  ]) {
    assert.match(rawReport[field], GCM_CIPHERTEXT_RE, `Expected ${field} to be AES-256-GCM encrypted`);
  }
  assert.ok(!rawReport.ocrText.includes('Bang chung'));
  assert.ok(!rawReport.textContent.includes(sensitiveText));
  assert.ok(!rawReport.studentNote.includes(sensitiveNote));
  assert.ok(!rawReport.evidenceImage.startsWith('data:image/'));
  for (const step of rawReport.actionableSteps) {
    assert.match(step, GCM_CIPHERTEXT_RE);
  }
  assert.equal(rawReport.internalNotes.length, 1);
  assert.match(rawReport.internalNotes[0].content, GCM_CIPHERTEXT_RE);
  assert.ok(!rawReport.internalNotes[0].content.includes(noteSecret));

  assert.ok(rawMessages.length >= 3);
  for (const rawMsg of rawMessages) {
    assert.equal(rawMsg.tokenId, undefined);
    assert.equal(rawMsg.caseCode, caseCode);
    assert.match(rawMsg.content, GCM_CIPHERTEXT_RE);
    assert.ok(!rawMsg.content.includes(counselorMsgSecret));
    assert.ok(!rawMsg.content.includes(sensitiveNote));
  }

  // Blinded dedup shingles
  assert.ok(rawReport.contentTokens.length > 0);
  for (const tok of rawReport.contentTokens) {
    assert.match(tok, /^[0-9a-f]{16}$/);
  }

  // Verify manual decryption using DEK + AAD recovers original plaintext
  const dekBuf = cryptoVault.resolveDataEncryptionKey(ctx.dataEncryptionKey);
  assert.equal(cryptoVault.decryptText(rawReport.textContent, dekBuf, caseCode), sensitiveText);
  assert.equal(
    cryptoVault.decryptText(rawReport.internalNotes[0].content, dekBuf, caseCode),
    noteSecret
  );
});

// =====================================================================
// TEST 2: PIN PROTECTION, BRUTE-FORCE LOOKUP, ZERO-LOG HEADERS & CLIENT ZERO-TRACE
// =====================================================================
test('Anonymity & Zero-Trace: PIN enforcement, lookup brute-force 429, no-store/no-cookie headers, field redaction & client audit', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());

  // Invalid PIN format rejected
  const badPinCreate = await ctx.request('/api/reports', {
    method: 'POST',
    body: { text: 'Bạn nói xấu em trên mạng rất nhiều lần', pin: '12' },
  });
  assert.equal(badPinCreate.status, 400);

  // Create PIN-protected report
  const created = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      grade_level: '10',
      text: 'Bạn lập tài khoản giả đăng ảnh chế giễu mình trên mạng.',
      student_note: 'Em đặt mã PIN để chỉ mình em đọc được.',
      pin: '135790',
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('set-cookie'), null);
  assert.match(created.headers.get('cache-control') || '', /no-store/i);
  assert.equal(created.headers.get('referrer-policy'), 'no-referrer');
  assert.match(created.headers.get('permissions-policy') || '', /geolocation=\(\).*camera=\(\).*microphone=\(\)/);

  const { tokenId, caseCode } = created.data.report;

  // Admin adds internal note & manual risk change so we verify student lookup strips them
  const adminLogin = await ctx.request('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'SuperAdmin@2026!' },
  });
  const adminHeaders = { authorization: `Bearer ${adminLogin.data.token}` };
  await ctx.request(`/api/counselor/reports/${caseCode}/notes`, {
    method: 'POST',
    headers: adminHeaders,
    body: { content: 'Ghi chú nội bộ chỉ dành cho Tổ tư vấn' },
  });
  await ctx.request(`/api/counselor/reports/${caseCode}/risk`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: { riskLevel: 3, reason: 'Có dấu hiệu leo thang nghiêm trọng' },
  });

  // Missing / wrong PIN rejected cleanly
  const noPinLookup = await ctx.request('/api/student/lookup', {
    method: 'POST',
    body: { tokenId },
  });
  assert.equal(noPinLookup.status, 401);
  assert.equal(noPinLookup.data.code, 'PIN_REQUIRED');

  const wrongPinLookup = await ctx.request('/api/student/lookup', {
    method: 'POST',
    body: { tokenId, pin: '000000' },
  });
  assert.equal(wrongPinLookup.status, 401);
  assert.equal(wrongPinLookup.data.code, 'INVALID_PIN');

  const wrongPinMsg = await ctx.request('/api/student/messages', {
    method: 'POST',
    body: { tokenId, pin: '000000', content: 'Tin nhắn thử sai PIN' },
  });
  assert.equal(wrongPinMsg.status, 401);

  // Valid PIN succeeds with strict privacy headers & strict DTO redaction
  const okLookup = await ctx.request('/api/student/lookup', {
    method: 'POST',
    body: { tokenId, pin: '135790' },
  });
  assert.equal(okLookup.status, 200);
  assert.equal(okLookup.headers.get('set-cookie'), null);
  assert.match(okLookup.headers.get('cache-control') || '', /no-store/i);
  assert.equal(okLookup.headers.get('referrer-policy'), 'no-referrer');

  const sReport = okLookup.data.report;
  assert.equal(sReport.tokenId, undefined);
  assert.equal(sReport.tokenHash, undefined);
  assert.equal(sReport.pinHash, undefined);
  assert.equal(sReport.internalNotes, undefined);
  assert.equal(sReport.assignedCounselor, undefined);
  assert.equal(sReport.assignedCounselorName, undefined);
  assert.equal(sReport.riskHistory, undefined);
  assert.equal(sReport.forensicsReasons, undefined);

  const okMsg = await ctx.request('/api/student/messages', {
    method: 'POST',
    body: { tokenId, pin: '135790', content: 'Em cảm ơn thầy cô đã lắng nghe ạ.' },
  });
  assert.equal(okMsg.status, 201);
  assert.equal(okMsg.headers.get('set-cookie'), null);

  // Separate server instance to test Lookup Brute-Force (>5 attempts -> 429 + Retry-After)
  const bruteCtx = await startTestServer({
    lookupRateLimit: { maxAttempts: 5, windowMs: 15 * 60 * 1000, lockMs: 15 * 60 * 1000 },
  });
  t.after(() => bruteCtx.close());

  for (let i = 0; i < 5; i += 1) {
    const tStart = Date.now();
    const badAttempt = await bruteCtx.request('/api/student/lookup', {
      method: 'POST',
      body: { tokenId: 'SS-2345-6789-ABCD-EFGH-JKMN' },
    });
    const elapsedMs = Date.now() - tStart;
    assert.equal(badAttempt.status, 404);
    assert.ok(elapsedMs >= 90, `Expected constant-time/failure delay >= 90ms, got ${elapsedMs}ms`);
  }

  const rateLimitedLookup = await bruteCtx.request('/api/student/lookup', {
    method: 'POST',
    body: { tokenId: 'SS-2345-6789-ABCD-EFGH-JKMN' },
  });
  assert.equal(rateLimitedLookup.status, 429);
  assert.ok(rateLimitedLookup.headers.get('retry-after'));

  // Zero IP/User-Agent stored in schemas or DB
  assert.equal(ReportModel.schema.path('ip'), undefined);
  assert.equal(ReportModel.schema.path('userAgent'), undefined);
  assert.equal(MessageModel.schema.path('ip'), undefined);
  assert.equal(AuditLogModel.schema.path('ip'), undefined);

  // Client-side Zero-Trace & Panic & Offline QR verification
  const studentJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'student.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const qrJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'qr-offline.js'), 'utf8');

  assert.doesNotMatch(studentJs, /localStorage\.setItem\s*\(\s*['"]safeschool_my_tickets['"]/);
  assert.match(studentJs, /localStorage\.removeItem\s*\(\s*['"]safeschool_my_tickets['"]\s*\)/);
  assert.match(studentJs, /\/api\/student\/lookup/);
  assert.match(studentJs, /\/api\/student\/messages/);
  assert.match(studentJs, /window\.location\.replace\s*\(\s*['"]https:\/\/www\.google\.com['"]\s*\)/);
  assert.match(studentJs, /Escape/);
  assert.match(studentJs, /drawQrToCanvas/);
  assert.match(indexHtml, /id="btn-panic-exit"/);
  assert.match(indexHtml, /id="btn-download-txt"/);
  assert.match(indexHtml, /id="btn-download-receipt"/);
  assert.match(indexHtml, /src="\/qr-offline\.js"/);

  // Run offline QR encoder matrix generator in clean VM
  const sandbox = { window: {} };
  vm.runInNewContext(qrJs, sandbox);
  const qr = sandbox.window.SafeSchoolQR.encodeQrMatrix(tokenId);
  assert.ok(qr && qr.size >= 21 && Array.isArray(qr.modules) && qr.modules.length === qr.size);
});

// =====================================================================
// TEST 3: EXIF / GPS / PNG TEXT METADATA STRIPPING (PRE-STRIP FORENSICS KEPT)
// =====================================================================
test('Metadata Stripping: Forensics flags AI/EXIF before strip while stored evidenceImage has ZERO EXIF/GPS/tEXt', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());

  // 1. Direct Rust stripImageMetadata checks (PNG, JPEG, WebP)
  const crispPng = await createCrispScreenshot('png');
  const pngWithMeta = injectPngTextChunk(
    crispPng,
    'parameters',
    'Steps: 30, Stable Diffusion XL, Adobe Photoshop, GPSLatitude: 10.8231'
  );
  const strippedPng = await nativeCore.stripImageMetadata(pngWithMeta, 'png');
  assert.equal(strippedPng.includes(Buffer.from('tEXt')), false);
  assert.equal(strippedPng.includes(Buffer.from('Stable Diffusion')), false);
  assert.equal(strippedPng.includes(Buffer.from('GPSLatitude')), false);

  const crispJpeg = await createCrispScreenshot('jpeg');
  const jpegWithExif = await sharp(crispJpeg)
    .withMetadata({
      orientation: 6,
      exif: {
        IFD0: { Make: 'SonyTestCam', Model: 'XperiaSecret99' },
        IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '10/1 50/1 12/1' },
      },
    })
    .jpeg({ quality: 92 })
    .toBuffer();
  assert.ok(jpegWithExif.includes(Buffer.from('SonyTestCam')));

  const strippedJpeg = await nativeCore.stripImageMetadata(jpegWithExif, 'jpeg');
  assert.equal(strippedJpeg.includes(Buffer.from('SonyTestCam')), false);
  assert.equal(strippedJpeg.includes(Buffer.from('XperiaSecret99')), false);
  assert.equal(strippedJpeg.includes(Buffer.from('Exif')), false);
  const strippedJpegMeta = await sharp(strippedJpeg).metadata();
  assert.equal(strippedJpegMeta.exif, undefined);
  // Orientation 6 applied: 640x220 rotated upright -> 220x640
  assert.equal(strippedJpegMeta.width, 220);
  assert.equal(strippedJpegMeta.height, 640);

  // 2. Full /api/reports flow: PNG with AI metadata flagged BEFORE strip, stored clean AFTER strip
  const pngReportRes = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      grade_level: '11',
      text: 'Bạn ghép ảnh của em để bôi nhọ trên nhóm lớp.',
      imageDataUrl: `data:image/png;base64,${pngWithMeta.toString('base64')}`,
    },
  });
  assert.equal(pngReportRes.status, 201);
  assert.equal(pngReportRes.data.report.suspectedAiOrEdited, true);
  assert.ok(pngReportRes.data.report.authenticityScore < 65);
  assert.ok(pngReportRes.data.report.forensicsReasons.length > 0);

  // 3. Full /api/reports flow: JPEG with EXIF Make/Model/GPS stored with 0 EXIF/GPS remaining
  const jpegReportRes = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      grade_level: '12',
      text: 'Ảnh chụp màn hình điện thoại bị quay dọc có chứa EXIF GPS.',
      imageDataUrl: `data:image/jpeg;base64,${jpegWithExif.toString('base64')}`,
    },
  });
  assert.equal(jpegReportRes.status, 201);

  const adminLogin = await ctx.request('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'SuperAdmin@2026!' },
  });
  const adminHeaders = { authorization: `Bearer ${adminLogin.data.token}` };

  const storedPngDetail = await ctx.request(
    `/api/counselor/reports/${pngReportRes.data.report.caseCode}`,
    { headers: adminHeaders }
  );
  assert.equal(storedPngDetail.status, 200);
  const storedPngB64 = storedPngDetail.data.report.evidenceImage.split(',')[1];
  const storedPngBuf = Buffer.from(storedPngB64, 'base64');
  assert.equal(storedPngBuf.includes(Buffer.from('tEXt')), false);
  assert.equal(storedPngBuf.includes(Buffer.from('iTXt')), false);
  assert.equal(storedPngBuf.includes(Buffer.from('zTXt')), false);
  assert.equal(storedPngBuf.includes(Buffer.from('Stable Diffusion')), false);
  assert.equal(storedPngBuf.includes(Buffer.from('Photoshop')), false);
  assert.equal(storedPngBuf.includes(Buffer.from('GPSLatitude')), false);

  const storedJpegDetail = await ctx.request(
    `/api/counselor/reports/${jpegReportRes.data.report.caseCode}`,
    { headers: adminHeaders }
  );
  assert.equal(storedJpegDetail.status, 200);
  const storedJpegB64 = storedJpegDetail.data.report.evidenceImage.split(',')[1];
  const storedJpegBuf = Buffer.from(storedJpegB64, 'base64');
  assert.equal(storedJpegBuf.includes(Buffer.from('SonyTestCam')), false);
  assert.equal(storedJpegBuf.includes(Buffer.from('XperiaSecret99')), false);
  assert.equal(storedJpegBuf.includes(Buffer.from('Exif')), false);
  const counselorJpegMeta = await sharp(storedJpegBuf).metadata();
  assert.equal(counselorJpegMeta.exif, undefined);
  assert.equal(counselorJpegMeta.xmp, undefined);
  assert.equal(counselorJpegMeta.iptc, undefined);
});

// =====================================================================
// TEST 4: ADMIN GOVERNANCE, RBAC, LOCKOUT, CASE CONTROLS, AUDIT LOGS & EXPORT
// =====================================================================
test('Admin Governance: Strong passwords, mustChangePassword, Force Logout, 5-fail DB lockout, Case Claim/Assign/Notes/Risk/Tags/Lock, Immutable Audit Logs, System Health & Export', async (t) => {
  const secretKey1 = 'AIzaSyTestSecretKeyOne1234';
  const secretKey2 = 'AIzaSyTestSecretKeyTwo5678';
  const ctx = await startTestServer({
    geminiApiKeys: `${secretKey1};${secretKey2}`,
    loginRateLimit: { maxAttempts: 25, windowMs: 60000, lockMs: 60000 },
  });
  t.after(() => ctx.close());

  const adminLogin = await ctx.request('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'SuperAdmin@2026!' },
  });
  assert.equal(adminLogin.status, 200);
  const adminHeaders = { authorization: `Bearer ${adminLogin.data.token}` };

  // 1. Strong password policy on POST /api/admin/users
  for (const weakPw of ['123456', 'password', 'Password1', 'Short@1']) {
    const weakRes = await ctx.request('/api/admin/users', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        username: 'weak_user',
        password: weakPw,
        fullName: 'Weak User',
        role: 'COUNSELOR',
      },
    });
    assert.equal(weakRes.status, 400, `Weak password "${weakPw}" must be rejected`);
    assert.equal(weakRes.data.code, 'WEAK_PASSWORD');
  }

  // Create counselor1, counselor2, and lock_target
  const c1Create = await ctx.request('/api/admin/users', {
    method: 'POST',
    headers: adminHeaders,
    body: {
      username: 'counselor1',
      password: 'Counselor1@2026!',
      fullName: 'Cô Lan Tư Vấn',
      role: 'COUNSELOR',
    },
  });
  assert.equal(c1Create.status, 201);
  assert.equal(c1Create.data.user.mustChangePassword, true);
  const c1Id = c1Create.data.user.id;

  const c2Create = await ctx.request('/api/admin/users', {
    method: 'POST',
    headers: adminHeaders,
    body: {
      username: 'counselor2',
      password: 'Counselor2@2026!',
      fullName: 'Thầy Hùng Tư Vấn',
      role: 'COUNSELOR',
    },
  });
  assert.equal(c2Create.status, 201);

  const lockUserCreate = await ctx.request('/api/admin/users', {
    method: 'POST',
    headers: adminHeaders,
    body: {
      username: 'lock_target',
      password: 'LockTarget@2026!',
      fullName: 'Tài khoản kiểm thử khóa',
      role: 'COUNSELOR',
    },
  });
  assert.equal(lockUserCreate.status, 201);

  // 2. mustChangePassword blocks /api/counselor/* until POST /api/auth/change-password
  const c1FirstLogin = await ctx.request('/api/auth/login', {
    method: 'POST',
    body: { username: 'counselor1', password: 'Counselor1@2026!' },
  });
  assert.equal(c1FirstLogin.status, 200);
  assert.equal(c1FirstLogin.data.mustChangePassword, true);
  const c1OldHeaders = { authorization: `Bearer ${c1FirstLogin.data.token}` };

  const blockedDash = await ctx.request('/api/counselor/dashboard', { headers: c1OldHeaders });
  assert.equal(blockedDash.status, 403);
  assert.equal(blockedDash.data.code, 'MUST_CHANGE_PASSWORD');

  const changePwRes = await ctx.request('/api/auth/change-password', {
    method: 'POST',
    headers: c1OldHeaders,
    body: { newPassword: 'Counselor1New@2026!' },
  });
  assert.equal(changePwRes.status, 200);
  assert.equal(changePwRes.data.mustChangePassword, false);
  let c1Headers = { authorization: `Bearer ${changePwRes.data.token}` };

  // Old JWT (tokenVersion 0) is immediately revoked
  const oldJwtCheck = await ctx.request('/api/counselor/dashboard', { headers: c1OldHeaders });
  assert.equal(oldJwtCheck.status, 401);
  assert.equal(oldJwtCheck.data.code, 'TOKEN_REVOKED');

  // New JWT works
  const c1DashOk = await ctx.request('/api/counselor/dashboard', { headers: c1Headers });
  assert.equal(c1DashOk.status, 200);

  // Counselor2 also changes initial password
  const c2Login = await ctx.request('/api/auth/login', {
    method: 'POST',
    body: { username: 'counselor2', password: 'Counselor2@2026!' },
  });
  const c2ChangePw = await ctx.request('/api/auth/change-password', {
    method: 'POST',
    headers: { authorization: `Bearer ${c2Login.data.token}` },
    body: { newPassword: 'Counselor2New@2026!' },
  });
  assert.equal(c2ChangePw.status, 200);
  const c2Headers = { authorization: `Bearer ${c2ChangePw.data.token}` };

  // 3. SUPER_ADMIN Force Logout increments tokenVersion -> immediate 401 TOKEN_REVOKED
  const forceLogoutRes = await ctx.request(`/api/admin/users/${c1Id}/force-logout`, {
    method: 'POST',
    headers: adminHeaders,
  });
  assert.equal(forceLogoutRes.status, 200);

  const revokedAfterForce = await ctx.request('/api/counselor/dashboard', { headers: c1Headers });
  assert.equal(revokedAfterForce.status, 401);
  assert.equal(revokedAfterForce.data.code, 'TOKEN_REVOKED');

  // Re-login counselor1 for subsequent case tests
  const c1Relogin = await ctx.request('/api/auth/login', {
    method: 'POST',
    body: { username: 'counselor1', password: 'Counselor1New@2026!' },
  });
  assert.equal(c1Relogin.status, 200);
  c1Headers = { authorization: `Bearer ${c1Relogin.data.token}` };

  // 4. 5 consecutive wrong password attempts -> 423 ACCOUNT_TEMP_LOCKED + LOGIN_LOCKED_ALERT + SSE security_alert
  const sseAbort = new AbortController();
  const alertStream = await fetch(`${ctx.baseUrl}/api/counselor/alerts/stream`, {
    headers: adminHeaders,
    signal: sseAbort.signal,
  });
  assert.equal(alertStream.status, 200);
  const reader = alertStream.body.getReader();
  const decoder = new TextDecoder();
  await reader.read(); // connected event

  for (let i = 1; i <= 4; i += 1) {
    const failAttempt = await ctx.request('/api/auth/login', {
      method: 'POST',
      body: { username: 'lock_target', password: 'WrongPassword@1' },
    });
    assert.equal(failAttempt.status, 401);
  }
  const fifthAttempt = await ctx.request('/api/auth/login', {
    method: 'POST',
    body: { username: 'lock_target', password: 'WrongPassword@1' },
  });
  assert.equal(fifthAttempt.status, 423);
  assert.equal(fifthAttempt.data.code, 'ACCOUNT_TEMP_LOCKED');
  assert.ok(fifthAttempt.headers.get('retry-after'));

  // Even correct password is blocked while temporarily locked
  const lockedCorrectPw = await ctx.request('/api/auth/login', {
    method: 'POST',
    body: { username: 'lock_target', password: 'LockTarget@2026!' },
  });
  assert.equal(lockedCorrectPw.status, 423);
  assert.equal(lockedCorrectPw.data.code, 'ACCOUNT_TEMP_LOCKED');

  let sseText = '';
  for (let i = 0; i < 4; i += 1) {
    const chunk = await reader.read();
    sseText += decoder.decode(chunk.value || new Uint8Array());
    if (sseText.includes('security_alert')) break;
  }
  assert.match(sseText, /event: security_alert/);
  assert.match(sseText, /LOGIN_LOCKED_ALERT/);
  assert.match(sseText, /lock_target/);
  await reader.cancel().catch(() => {});
  sseAbort.abort();

  // 5. Case Governance: Claim, Conflict 409, Assign, Internal Notes, Risk Override, Tags, Chat Lock, Templates
  const rawStudentText = 'Hội nhóm lớp lập confession bêu xấu và cô lập em cả tuần nay.';
  const reportCreate = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      grade_level: '11',
      text: rawStudentText,
      student_note: 'Em cần thầy cô hỗ trợ gấp.',
    },
  });
  assert.equal(reportCreate.status, 201);
  const { tokenId, caseCode } = reportCreate.data.report;

  // Claim by counselor1
  const claim1 = await ctx.request(`/api/counselor/reports/${caseCode}/claim`, {
    method: 'POST',
    headers: c1Headers,
  });
  assert.equal(claim1.status, 200);
  assert.equal(claim1.data.report.assignedCounselor, 'counselor1');
  assert.equal(claim1.data.report.status, 'IN_PROGRESS');

  // Claim conflict by counselor2 -> 409 CASE_ALREADY_CLAIMED
  const claimConflict = await ctx.request(`/api/counselor/reports/${caseCode}/claim`, {
    method: 'POST',
    headers: c2Headers,
  });
  assert.equal(claimConflict.status, 409);
  assert.equal(claimConflict.data.code, 'CASE_ALREADY_CLAIMED');

  // Assign: COUNSELOR forbidden (403), SUPER_ADMIN succeeds (200)
  const assignForbidden = await ctx.request(`/api/counselor/reports/${caseCode}/assign`, {
    method: 'PATCH',
    headers: c1Headers,
    body: { counselorUsername: 'counselor2' },
  });
  assert.equal(assignForbidden.status, 403);

  const assignOk = await ctx.request(`/api/counselor/reports/${caseCode}/assign`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: { counselorUsername: 'counselor2' },
  });
  assert.equal(assignOk.status, 200);
  assert.equal(assignOk.data.report.assignedCounselor, 'counselor2');

  // Internal Notes: encrypted in DB, visible to counselors, NEVER leaked to student
  const secretInternalNote = 'Ghi chú nội bộ mật: nghi vấn liên quan nhóm ngoài trường.';
  const addNote = await ctx.request(`/api/counselor/reports/${caseCode}/notes`, {
    method: 'POST',
    headers: c2Headers,
    body: { content: secretInternalNote },
  });
  assert.equal(addNote.status, 201);
  assert.equal(addNote.data.internalNotes.length, 1);
  assert.equal(addNote.data.internalNotes[0].content, secretInternalNote);

  const rawCaseDoc = await ctx.db._inspectRawReport(caseCode);
  assert.match(rawCaseDoc.internalNotes[0].content, GCM_CIPHERTEXT_RE);

  const studentLookupBeforeLock = await ctx.request('/api/student/lookup', {
    method: 'POST',
    body: { tokenId },
  });
  assert.equal(studentLookupBeforeLock.status, 200);
  assert.equal(studentLookupBeforeLock.data.report.internalNotes, undefined);
  assert.doesNotMatch(JSON.stringify(studentLookupBeforeLock.data), /Ghi chú nội bộ mật/);

  // Manual Risk Override (mandatory reason + riskHistory)
  const riskMissingReason = await ctx.request(`/api/counselor/reports/${caseCode}/risk`, {
    method: 'PATCH',
    headers: c2Headers,
    body: { riskLevel: 3, reason: '' },
  });
  assert.equal(riskMissingReason.status, 400);

  const riskOk = await ctx.request(`/api/counselor/reports/${caseCode}/risk`, {
    method: 'PATCH',
    headers: c2Headers,
    body: { riskLevel: 3, reason: 'Phát hiện đối tượng đe dọa trực tiếp bên ngoài cổng trường' },
  });
  assert.equal(riskOk.status, 200);
  assert.equal(riskOk.data.report.riskLevel, 3);
  assert.equal(riskOk.data.report.urgentAlert, true);
  assert.equal(riskOk.data.report.riskHistory.length, 1);
  assert.equal(riskOk.data.report.riskHistory[0].changedBy, 'counselor2');

  // Tags
  const badTags = await ctx.request(`/api/counselor/reports/${caseCode}/tags`, {
    method: 'PATCH',
    headers: c2Headers,
    body: { tags: ['NhanKhongHopLe'] },
  });
  assert.equal(badTags.status, 400);

  const okTags = await ctx.request(`/api/counselor/reports/${caseCode}/tags`, {
    method: 'PATCH',
    headers: c2Headers,
    body: { tags: [ALLOWED_CASE_TAGS[1], ALLOWED_CASE_TAGS[2]] },
  });
  assert.equal(okTags.status, 200);
  assert.deepEqual(okTags.data.report.tags, [ALLOWED_CASE_TAGS[1], ALLOWED_CASE_TAGS[2]]);

  // Chat Lock: COUNSELOR 403, SUPER_ADMIN 200 -> blocks student message with 403 CASE_CHAT_LOCKED
  const lockForbidden = await ctx.request(`/api/counselor/reports/${caseCode}/lock`, {
    method: 'PATCH',
    headers: c2Headers,
    body: { isChatLocked: true, reason: 'Test' },
  });
  assert.equal(lockForbidden.status, 403);

  const lockOk = await ctx.request(`/api/counselor/reports/${caseCode}/lock`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: { isChatLocked: true, reason: 'Tạm khóa trao đổi để xác minh nội bộ' },
  });
  assert.equal(lockOk.status, 200);
  assert.equal(lockOk.data.report.isChatLocked, true);

  const lockedStudentMsg = await ctx.request('/api/student/messages', {
    method: 'POST',
    body: { tokenId, content: 'Em muốn nhắn thêm tin mới ạ.' },
  });
  assert.equal(lockedStudentMsg.status, 403);
  assert.equal(lockedStudentMsg.data.code, 'CASE_CHAT_LOCKED');

  const unlockOk = await ctx.request(`/api/counselor/reports/${caseCode}/lock`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: { isChatLocked: false },
  });
  assert.equal(unlockOk.status, 200);
  const unlockedStudentMsg = await ctx.request('/api/student/messages', {
    method: 'POST',
    body: { tokenId, content: 'Em đã nhận được hỗ trợ sau khi mở khóa.' },
  });
  assert.equal(unlockedStudentMsg.status, 201);

  // Quick Reply Templates
  const templatesRes = await ctx.request('/api/counselor/templates', { headers: c2Headers });
  assert.equal(templatesRes.status, 200);
  assert.ok(Array.isArray(templatesRes.data.templates) && templatesRes.data.templates.length >= 5);
  assert.deepEqual(templatesRes.data.allowedTags, ALLOWED_CASE_TAGS);

  // Read counselor detail so VIEW_CASE audit entry is recorded
  const viewCaseRes = await ctx.request(`/api/counselor/reports/${caseCode}`, {
    headers: c2Headers,
  });
  assert.equal(viewCaseRes.status, 200);

  // 6. Immutable Audit Logs
  const auditForbidden = await ctx.request('/api/admin/audit-logs', { headers: c1Headers });
  assert.equal(auditForbidden.status, 403);

  const caseAuditRes = await ctx.request(`/api/admin/audit-logs?targetCaseCode=${caseCode}`, {
    headers: adminHeaders,
  });
  assert.equal(caseAuditRes.status, 200);
  const caseActions = new Set(caseAuditRes.data.logs.map((l) => l.action));
  for (const expectedAction of [
    'CLAIM_CASE',
    'ASSIGN_CASE',
    'ADD_INTERNAL_NOTE',
    'CHANGE_RISK_LEVEL',
    'UPDATE_TAGS',
    'LOCK_CASE',
    'UNLOCK_CASE',
    'VIEW_CASE',
  ]) {
    assert.ok(caseActions.has(expectedAction), `Expected audit action ${expectedAction}`);
  }

  const lockedAuditRes = await ctx.request('/api/admin/audit-logs?action=LOGIN_LOCKED_ALERT', {
    headers: adminHeaders,
  });
  assert.equal(lockedAuditRes.status, 200);
  assert.ok(lockedAuditRes.data.logs.some((l) => l.targetUsername === 'lock_target'));

  const forceAuditRes = await ctx.request('/api/admin/audit-logs?action=FORCE_LOGOUT', {
    headers: adminHeaders,
  });
  assert.equal(forceAuditRes.status, 200);
  assert.ok(forceAuditRes.data.logs.some((l) => l.targetUsername === 'counselor1'));

  // Schema-level immutability hooks block update/delete on AuditLogModel
  await assert.rejects(() => AuditLogModel.updateOne({}, { action: 'TAMPERED' }), /AUDIT_LOG_IMMUTABLE|bất biến/i);
  await assert.rejects(() => AuditLogModel.deleteOne({}), /AUDIT_LOG_IMMUTABLE|bất biến/i);
  await assert.rejects(() => AuditLogModel.findOneAndUpdate({}, { action: 'TAMPERED' }), /AUDIT_LOG_IMMUTABLE|bất biến/i);

  const auditDeleteHttp = await ctx.request('/api/admin/audit-logs/000000000000000000000001', {
    method: 'DELETE',
    headers: adminHeaders,
  });
  assert.equal(auditDeleteHttp.status, 404);

  // 7. System Health & Aggregate Export (SUPER_ADMIN only, masked keys, 0 raw student text)
  const healthForbidden = await ctx.request('/api/admin/system-health', { headers: c1Headers });
  assert.equal(healthForbidden.status, 403);
  const exportForbidden = await ctx.request('/api/admin/analytics/export?format=json', {
    headers: c1Headers,
  });
  assert.equal(exportForbidden.status, 403);

  const healthRes = await ctx.request('/api/admin/system-health', { headers: adminHeaders });
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.data.mongodb.connected, true);
  assert.equal(healthRes.data.nativeCore.loaded, true);
  assert.equal(healthRes.data.geminiKeys.totalKeys, 2);
  assert.deepEqual(
    healthRes.data.geminiKeys.keys.map((k) => k.maskedKey),
    ['AIza...1234', 'AIza...5678']
  );
  const healthSerialized = JSON.stringify(healthRes.data);
  assert.ok(!healthSerialized.includes(secretKey1));
  assert.ok(!healthSerialized.includes(secretKey2));
  assert.ok(healthRes.data.localGuard.blockedTotal !== undefined);

  // Also check apiKeyPool.getDetailedPoolStatus directly
  const pool = createApiKeyPool(`${secretKey1};${secretKey2}`);
  const detailed = pool.getDetailedPoolStatus();
  assert.equal(detailed[0].maskedKey, 'AIza...1234');
  assert.equal(detailed[1].maskedKey, 'AIza...5678');

  const exportJson = await ctx.request('/api/admin/analytics/export?format=json', {
    headers: adminHeaders,
  });
  assert.equal(exportJson.status, 200);
  assert.ok(exportJson.data.analytics.total >= 1);
  assert.ok(Array.isArray(exportJson.data.analytics.byTag));
  assert.ok(Array.isArray(exportJson.data.analytics.weeklyBuckets));
  assert.ok(Array.isArray(exportJson.data.analytics.monthlyBuckets));
  const jsonExportStr = JSON.stringify(exportJson.data);
  assert.ok(!jsonExportStr.includes(rawStudentText));
  assert.ok(!jsonExportStr.includes(secretInternalNote));
  assert.ok(!jsonExportStr.includes(tokenId));

  const exportCsv = await ctx.request('/api/admin/analytics/export?format=csv', {
    headers: adminHeaders,
  });
  assert.equal(exportCsv.status, 200);
  assert.match(exportCsv.data, /caseCode/);
  assert.ok(!exportCsv.data.includes(rawStudentText));
  assert.ok(!exportCsv.data.includes(secretInternalNote));
  assert.ok(!exportCsv.data.includes(tokenId));

  const exportAudit = await ctx.request('/api/admin/audit-logs?action=EXPORT_REPORT', {
    headers: adminHeaders,
  });
  assert.equal(exportAudit.status, 200);
  assert.ok(exportAudit.data.logs.length >= 2);
});
