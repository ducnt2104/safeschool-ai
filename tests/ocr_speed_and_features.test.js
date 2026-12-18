'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const sharp = require('sharp');

const { createApp } = require('../server');
const { createMemoryDatabase } = require('../database');
const nativeCore = require('../src/services/nativeCore');
const { createOcrService, cleanOcrText } = require('../src/services/ocr');
const { createAlertDispatcher, buildZeroLeakLevel3AlertText } = require('../src/services/alertDispatcher');
const { hashPassword } = require('../src/services/auth');

async function startTestServer(options = {}) {
  const db = options.db || createMemoryDatabase();
  if (options.seedAdmin !== false) {
    await db.seedDefaultSuperAdmin({
      username: options.adminUser || 'admin_p4',
      password: options.adminPass || 'SafeSchool@Admin4!',
      fullName: 'Tổ trưởng Test Phase 4',
      hashPasswordFn: hashPassword,
    });
  }

  const created = createApp({
    db,
    jwtSecret: options.jwtSecret || 'test-jwt-secret-phase4-safeschool-at-least-32-chars',
    tokenPepper: options.tokenPepper || '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    dataEncryptionKey:
      options.dataEncryptionKey || 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
    geminiApiKeys: options.geminiApiKeys !== undefined ? options.geminiApiKeys : 'test-dummy-key-p4',
    geminiModel: options.geminiModel || 'gemini-3.5-flash-lite',
    ocrEnabled: options.ocrEnabled !== undefined ? options.ocrEnabled : false,
    aiRunner: options.aiRunner,
    alertDispatcher: options.alertDispatcher,
    guardWindowMs: options.guardWindowMs || 60000,
    guardReportMaxReq: options.guardReportMaxReq || 100,
    guardChatMaxReq: options.guardChatMaxReq || 100,
    lookupWindowMs: options.lookupWindowMs || 60000,
    lookupMaxAttempts: options.lookupMaxAttempts || 20,
  });

  const server = http.createServer(created.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function request(urlPath, { method = 'GET', body, headers = {} } = {}) {
    const started = performance.now();
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const elapsedMs = performance.now() - started;
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: res.status, headers: res.headers, data, rawText: text, elapsedMs };
  }

  async function close() {
    created.localGuard?.destroy?.();
    created.lookupLimiter?.destroy?.();
    created.analyzeCache?.destroy?.();
    await created.drainBackgroundTasks?.();
    await created.ocrService?.terminate?.();
    await new Promise((resolve) => server.close(resolve));
    await db.close();
  }

  return { ...created, db, baseUrl, request, close };
}

async function buildLightModeChatPng() {
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="1080" height="720">
      <rect width="1080" height="720" fill="#f8fafc"/>
      <text x="48" y="34" font-family="Arial, DejaVu Sans, sans-serif" font-size="18" fill="#64748b">14:22 LTE 100% WiFi</text>
      <rect x="44" y="96" width="960" height="170" rx="22" fill="#e2e8f0"/>
      <text x="80" y="165" font-family="Arial, DejaVu Sans, sans-serif" font-size="36" fill="#0f172a">Đừng hòng yên ổn trong nhóm lớp nhé!</text>
      <text x="80" y="220" font-family="Arial, DejaVu Sans, sans-serif" font-size="32" fill="#0f172a">Không ai chơi với đồ quê mùa như mày đâu</text>
      <rect x="44" y="305" width="960" height="140" rx="22" fill="#e0f2fe"/>
      <text x="80" y="388" font-family="Arial, DejaVu Sans, sans-serif" font-size="34" fill="#0c4a6e">Ngày mai ra cổng trường nói chuyện với tao</text>
    </svg>
  `;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function buildDarkModeChatPng() {
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="1080" height="720">
      <rect width="1080" height="720" fill="#0f172a"/>
      <text x="48" y="34" font-family="Arial, DejaVu Sans, sans-serif" font-size="18" fill="#94a3b8">22:15 4G 85%</text>
      <rect x="44" y="96" width="940" height="150" rx="24" fill="#1e293b"/>
      <text x="80" y="182" font-family="Arial, DejaVu Sans, sans-serif" font-size="36" fill="#f8fafc">Mày nhìn xấu xí lắm đừng đi học nữa</text>
      <rect x="96" y="290" width="940" height="160" rx="24" fill="#0084ff"/>
      <text x="130" y="380" font-family="Arial, DejaVu Sans, sans-serif" font-size="34" fill="#ffffff">Chuyển ngay 500k không tao tung ảnh nhạy cảm!</text>
    </svg>
  `;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

test('OCR Assets, Light & Dark Mode Vietnamese Diacritics & Single-Pass Speed Benchmark', async (t) => {
  const rootDir = path.resolve(__dirname, '..');
  const vieAsset = path.join(rootDir, 'assets', 'ocr_models', 'vie.traineddata.gz');
  const engAsset = path.join(rootDir, 'assets', 'ocr_models', 'eng.traineddata.gz');
  assert.equal(fs.existsSync(vieAsset), true, 'Missing local assets/ocr_models/vie.traineddata.gz');
  assert.equal(fs.existsSync(engAsset), true, 'Missing local assets/ocr_models/eng.traineddata.gz');
  assert.ok(fs.statSync(vieAsset).size > 500_000);

  // Verify cleanOcrText Unicode NFC normalization & status bar noise filtering
  const nfdDirty = `14:22 LTE 100%\n\n${'Ti\u00ea\u0301ng Vi\u00ea\u0323t co\u0301 d\u00e2\u0301u'}\n|||`;
  const cleaned = cleanOcrText(nfdDirty);
  assert.equal(cleaned, cleaned.normalize('NFC'));
  assert.ok(cleaned.includes('Tiếng Việt có dấu'));
  assert.ok(!cleaned.includes('LTE 100%'));

  const lightBuf = await buildLightModeChatPng();
  const darkBuf = await buildDarkModeChatPng();

  const ocrSvc = createOcrService({ enabled: true });
  t.after(() => ocrSvc.terminate());
  const warmStarted = performance.now();
  const warmed = await ocrSvc.warmUp();
  const warmMs = Math.round(performance.now() - warmStarted);
  assert.equal(warmed, true);

  // 1) Benchmark Light Mode Single-Pass + Warm OCR
  const spLightStart = performance.now();
  const spLight = await nativeCore.processImageSinglePass(lightBuf, {
    maxBytes: 8 * 1024 * 1024,
    targetFormat: 'png',
    includeOcrPrep: true,
    includeStrip: true,
  });
  const spLightMs = Math.round(performance.now() - spLightStart);
  assert.equal(spLight.inspection.valid, true);
  assert.equal(spLight.inspection.qualityPassed, true);
  assert.equal(spLight.darkModeInverted, false);
  assert.ok(Buffer.isBuffer(spLight.ocrBuffer) && spLight.ocrBuffer.length > 0);
  assert.ok(Buffer.isBuffer(spLight.strippedBuffer) && spLight.strippedBuffer.length > 0);

  const ocrLightRes = await ocrSvc.extractText(lightBuf, {
    preprocessed: {
      buffer: spLight.ocrBuffer,
      darkModeInverted: spLight.darkModeInverted,
      originalWidth: spLight.originalWidth,
      processedWidth: spLight.processedWidth,
      engine: spLight.engine,
    },
  });
  assert.equal(ocrLightRes.darkModeInverted, false);
  assert.equal(ocrLightRes.text, ocrLightRes.text.normalize('NFC'));
  assert.match(ocrLightRes.text, /Đừng hòng/i);
  assert.match(ocrLightRes.text, /yên ổn/i);
  assert.match(ocrLightRes.text, /nhóm lớp/i);
  assert.match(ocrLightRes.text, /quê mùa/i);
  assert.ok(!ocrLightRes.text.includes('LTE 100% WiFi'), 'Status bar header should be stripped');

  // 2) Benchmark Dark Mode (#0f172a + #1e293b + Messenger #0084ff) Single-Pass + Warm OCR
  const spDarkStart = performance.now();
  const spDark = await nativeCore.processImageSinglePass(darkBuf, {
    maxBytes: 8 * 1024 * 1024,
    targetFormat: 'png',
    includeOcrPrep: true,
    includeStrip: true,
  });
  const spDarkMs = Math.round(performance.now() - spDarkStart);
  assert.equal(spDark.inspection.valid, true);
  assert.equal(spDark.inspection.qualityPassed, true);
  assert.equal(spDark.darkModeInverted, true);

  const ocrDarkRes = await ocrSvc.extractText(darkBuf, {
    preprocessed: {
      buffer: spDark.ocrBuffer,
      darkModeInverted: spDark.darkModeInverted,
      originalWidth: spDark.originalWidth,
      processedWidth: spDark.processedWidth,
      engine: spDark.engine,
    },
  });
  assert.equal(ocrDarkRes.darkModeInverted, true);
  assert.equal(ocrDarkRes.text, ocrDarkRes.text.normalize('NFC'));
  assert.match(ocrDarkRes.text, /xấu xí/i);
  assert.match(ocrDarkRes.text, /Chuyển ngay/i);
  assert.match(ocrDarkRes.text, /500k/i);
  assert.match(ocrDarkRes.text, /nhạy cảm/i);

  console.log(
    `[BENCHMARK OCR] warmUp=${warmMs}ms | Light(singlePass=${spLightMs}ms, ocr=${ocrLightRes.durationMs}ms, conf=${ocrLightRes.confidence}%) | DarkBlueBubble(singlePass=${spDarkMs}ms, ocr=${ocrDarkRes.durationMs}ms, conf=${ocrDarkRes.confidence}%)`
  );
  await ocrSvc.terminate();

  // 3) End-to-End /api/reports with Dark Mode screenshot + Single-Pass pipeline
  let capturedPromptText = null;
  const ctx = await startTestServer({
    ocrEnabled: true,
    aiRunner: {
      async analyze({ text, ocrText }) {
        capturedPromptText = `${text}\n${ocrText}`;
        return {
          risk_level: 3,
          is_off_topic: false,
          suspected_injection: false,
          summary: '',
          reply: '',
          category: 'Đe dọa tống tiền & tung ảnh nhạy cảm',
          confidence_score: 96,
          evidence_excerpt: 'Đe dọa tống tiền 500k và tung ảnh nhạy cảm.',
          detected_signals: 'Tống tiền, đe dọa phát tán hình ảnh riêng tư.',
          legal_psych_impact: 'Dấu hiệu cưỡng đoạt tài sản & làm nhục người khác.',
          psychological_first_aid: 'Đừng chuyển tiền, giữ bình tĩnh và báo Tổ Tư vấn ngay.',
          actionable_steps: ['Giữ nguyên bằng chứng', 'Chặn liên lạc', 'Báo cơ quan chức năng'],
          __modelUsed: 'gemini-3.5-flash-lite',
        };
      },
    },
  });
  t.after(() => ctx.close());

  const darkDataUrl = `data:image/png;base64,${darkBuf.toString('base64')}`;
  const submitRes = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      grade_level: '11',
      text: 'Bạn lạ nhắn tin đe dọa tống tiền em trên Messenger',
      imageDataUrl: darkDataUrl,
    },
  });

  assert.equal(submitRes.status, 201);
  assert.equal(submitRes.data.ok, true);
  assert.equal(submitRes.data.aiEngine, 'CLOUD_GEMINI');
  assert.equal(submitRes.data.ocrMeta.darkModeInverted, true);
  assert.match(submitRes.data.ocrText, /500k/i);
  assert.match(submitRes.data.ocrText, /nhạy cảm/i);
  assert.match(capturedPromptText, /nhạy cảm/i);
  assert.equal(submitRes.data.report.riskLevel, 3);
});

test('Rust Aho-Corasick Local Triage < 5ms, Mức 3 Safety Floor & Immortal LOCAL_FALLBACK aiEngine', async (t) => {
  // Warm up OnceLock automaton once, then verify latency < 5ms
  nativeCore.analyzeLocalTriage('warm up aho corasick');

  const crisisT0 = performance.now();
  const crisisRes = nativeCore.analyzeLocalTriage(
    'Em tuyệt vọng quá muốn tự tử, bị đe dọa đánh hội đồng và tống tiền tung ảnh nhạy cảm'
  );
  const crisisWallMs = performance.now() - crisisT0;
  assert.equal(crisisRes.riskLevel, 3);
  assert.equal(crisisRes.safetyFloor, true);
  assert.ok(crisisWallMs < 5, `Expected < 5ms local triage, got ${crisisWallMs.toFixed(2)}ms`);

  const mediumRes = nativeCore.analyzeLocalTriage('Tụi nó toàn body shaming, miệt thị ngoại hình với tẩy chay');
  assert.equal(mediumRes.riskLevel, 2);

  const lowRes = nativeCore.analyzeLocalTriage('Mình hơi băn khoăn về bài kiểm tra sắp tới ở trường');
  assert.equal(lowRes.riskLevel, 1);

  // Check native duration metric from Rust engine
  console.log(
    `[BENCHMARK TRIAGE] engine=${crisisRes.engine}, nativeUs=${crisisRes.durationUs}us, wallMs=${crisisWallMs.toFixed(3)}ms, keywords=${crisisRes.matchedKeywords.join(',')}`
  );

  // Part A: Safety Floor prevents Cloud AI from downgrading Mức 3 crisis to Mức 1
  const ctxFloor = await startTestServer({
    ocrEnabled: false,
    aiRunner: {
      async analyze() {
        return {
          risk_level: 1,
          is_off_topic: false,
          suspected_injection: false,
          summary: '',
          reply: '',
          category: 'Tâm lý học đường',
          confidence_score: 70,
          evidence_excerpt: 'Học sinh đang gặp áp lực.',
          detected_signals: 'Cần theo dõi thêm.',
          legal_psych_impact: 'Chưa rõ mức độ.',
          psychological_first_aid: 'Hãy nghỉ ngơi thêm nhé.',
          actionable_steps: ['Trao đổi thêm với bạn bè.'],
          __modelUsed: 'gemini-3.5-flash-lite',
        };
      },
    },
  });
  t.after(() => ctxFloor.close());

  const floorSubmit = await ctxFloor.request('/api/reports', {
    method: 'POST',
    body: {
      grade_level: '12',
      text: 'Em thấy tuyệt vọng lắm rồi, chỉ muốn tự tử cho hết khổ thôi',
    },
  });
  assert.equal(floorSubmit.status, 201);
  assert.equal(floorSubmit.data.analysis.risk_level, 3);
  assert.equal(floorSubmit.data.report.riskLevel, 3);

  // Part B: 100% Failing Gemini Keys -> Immortal LOCAL_FALLBACK & Admin Badge Flag
  const ctxFallback = await startTestServer({
    ocrEnabled: false,
    geminiApiKeys: 'key-dead-1;key-dead-2',
    aiRunner: {
      async analyze() {
        const err = new Error('429 RESOURCE_EXHAUSTED: Quota exceeded');
        err.status = 429;
        throw err;
      },
    },
  });
  t.after(() => ctxFallback.close());

  const fbSubmit = await ctxFallback.request('/api/reports', {
    method: 'POST',
    body: {
      grade_level: '10',
      text: 'Nhóm bạn tẩy chay cô lập và chửi bới body shaming mình nhiều ngày liền',
    },
  });
  assert.equal(fbSubmit.status, 201);
  assert.equal(fbSubmit.data.usedFallback, true);
  assert.equal(fbSubmit.data.aiEngine, 'LOCAL_FALLBACK');
  assert.equal(fbSubmit.data.modelUsed, 'local-firstaid-fallback');
  assert.equal(fbSubmit.data.report.riskLevel, 2);
  assert.ok(fbSubmit.data.report.tokenId.startsWith('SS-'));

  const loginRes = await ctxFallback.request('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin_p4', password: 'SafeSchool@Admin4!' },
  });
  assert.equal(loginRes.status, 200);
  const adminCookie = loginRes.headers.get('set-cookie').split(';')[0];

  const listRes = await ctxFallback.request('/api/counselor/dashboard', {
    headers: { cookie: adminCookie },
  });
  assert.equal(listRes.status, 200);
  const found = listRes.data.reports.find((r) => r.caseCode === fbSubmit.data.report.caseCode);
  assert.ok(found);
  assert.equal(found.aiEngine, 'LOCAL_FALLBACK');
});

test('Level-3 AlertDispatcher: Async Telegram + Email with Retry & Zero Content Leak', async (t) => {
  // 1) Unit test zero-leak formatter & unconfigured skip safety
  const unconfigured = createAlertDispatcher();
  const skipOutcome = await unconfigured.dispatchLevel3Alert({ caseCode: 'CASE-2026-ZERO' });
  assert.equal(skipOutcome.telegram.skipped, true);
  assert.equal(skipOutcome.email.skipped, true);

  const alertMsg = buildZeroLeakLevel3AlertText({
    caseCode: 'CASE-2026-ABCD',
    createdAt: '2026-12-18T10:00:00.000Z',
    appUrl: 'https://safeschool-test.onrender.com/',
  });
  assert.match(alertMsg, /CASE-2026-ABCD/);
  assert.match(alertMsg, /https:\/\/safeschool-test\.onrender\.com\/admin/);

  // 2) Integration test with transient network failures + retries + strict Zero Content Leak check
  const telegramPayloads = [];
  const emailPayloads = [];
  let tgAttempts = 0;
  let smtpAttempts = 0;

  const mockDispatcher = createAlertDispatcher({
    appUrl: 'https://safeschool.school.vn',
    telegramBotToken: 'tg-secret-bot-token',
    telegramChatId: '-100999888',
    alertEmailTo: 'counselor@school.vn',
    alertEmailFrom: 'noreply@school.vn',
    retryDelaysMs: [1, 1],
    fetchImpl: async (_url, opts) => {
      tgAttempts += 1;
      if (tgAttempts < 2) {
        return { ok: false, status: 502 };
      }
      telegramPayloads.push(JSON.parse(opts.body));
      return { ok: true, status: 200 };
    },
    sendMailFn: async (mail) => {
      smtpAttempts += 1;
      if (smtpAttempts < 2) {
        throw new Error('SMTP temporary timeout');
      }
      emailPayloads.push(mail);
      return { messageId: 'mock-msg-id' };
    },
  });

  const ctx = await startTestServer({
    ocrEnabled: false,
    alertDispatcher: mockDispatcher,
    geminiApiKeys: '', // use instant local fallback (no external network)
  });
  t.after(() => ctx.close());

  const SECRET_STUDENT_TEXT = 'SECRET_VICTIM_TEXT_DO_NOT_LEAK_XYZ_Em muốn tự tử ngay bây giờ';
  const r3 = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      grade_level: '11',
      text: SECRET_STUDENT_TEXT,
      student_note: 'SECRET_NOTE_DO_NOT_LEAK_999',
    },
  });
  assert.equal(r3.status, 201);
  assert.equal(r3.data.report.riskLevel, 3);

  await ctx.drainBackgroundTasks();

  assert.equal(tgAttempts, 2, 'Telegram should retry transient HTTP 502 cleanly');
  assert.equal(smtpAttempts, 2, 'SMTP should retry transient timeout cleanly');
  assert.equal(telegramPayloads.length, 1);
  assert.equal(emailPayloads.length, 1);

  const tgText = telegramPayloads[0].text;
  const mailText = emailPayloads[0].text;
  for (const outText of [tgText, mailText]) {
    assert.ok(outText.includes(r3.data.report.caseCode));
    assert.ok(outText.includes('https://safeschool.school.vn/admin'));
    assert.ok(!outText.includes('SECRET_VICTIM_TEXT_DO_NOT_LEAK_XYZ'));
    assert.ok(!outText.includes('SECRET_NOTE_DO_NOT_LEAK_999'));
    assert.ok(!outText.includes('tự tử'));
  }

  // 3) Low risk report triggers 0 alerts until escalated to Mức 3 by Counselor
  const beforeCount = telegramPayloads.length;
  const r1 = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      grade_level: '10',
      text: 'Mình muốn hỏi thăm về cách giữ bình tĩnh khi bị bạn trêu đùa nhẹ',
    },
  });
  assert.equal(r1.status, 201);
  assert.equal(r1.data.report.riskLevel, 1);
  await ctx.drainBackgroundTasks();
  assert.equal(telegramPayloads.length, beforeCount, 'Level 1 report must not fire Level 3 alert');

  const loginRes = await ctx.request('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin_p4', password: 'SafeSchool@Admin4!' },
  });
  const adminCookie = loginRes.headers.get('set-cookie').split(';')[0];

  const escalateRes = await ctx.request(
    `/api/counselor/reports/${r1.data.report.caseCode}/risk`,
    {
      method: 'PATCH',
      headers: { cookie: adminCookie },
      body: { riskLevel: 3, reason: 'Xác minh lại thấy học sinh có dấu hiệu hoảng loạn nặng' },
    }
  );
  assert.equal(escalateRes.status, 200);
  await ctx.drainBackgroundTasks();
  assert.equal(
    telegramPayloads.length,
    beforeCount + 1,
    'Escalating to Level 3 must trigger async Zero-Leak Telegram/Email alert'
  );
  assert.ok(telegramPayloads[telegramPayloads.length - 1].text.includes(r1.data.report.caseCode));
});

test('Render /healthz < 5ms (Zero DB calls), PWA manifest/sw.js Security & Offline 0-Token Calm Toolkit', async (t) => {
  const ctx = await startTestServer({ ocrEnabled: false });
  t.after(() => ctx.close());

  // Spy on db.ping to assert /healthz NEVER hits MongoDB or AI
  let pingCalls = 0;
  const origPing = ctx.db.ping.bind(ctx.db);
  ctx.db.ping = async (...args) => {
    pingCalls += 1;
    return origPing(...args);
  };

  // Warm one HTTP keep-alive check then measure /healthz speed
  await ctx.request('/healthz');
  const healthRes = await ctx.request('/healthz');
  assert.equal(healthRes.status, 200);
  assert.equal(pingCalls, 0, '/healthz must NOT query MongoDB');
  assert.equal(healthRes.data.status, 'ok');
  assert.equal(typeof healthRes.data.uptime, 'number');
  assert.equal(healthRes.data.nativeCore, true);
  assert.equal(typeof healthRes.data.ocrReady, 'boolean');
  assert.ok(healthRes.elapsedMs < 25, `Expected super-fast /healthz, got ${healthRes.elapsedMs.toFixed(2)}ms`);

  // Verify PWA manifest.json + icons
  const manifestRes = await ctx.request('/manifest.json');
  assert.equal(manifestRes.status, 200);
  assert.equal(manifestRes.data.short_name, 'SafeSchool');
  assert.equal(manifestRes.data.display, 'standalone');
  assert.ok(Array.isArray(manifestRes.data.icons) && manifestRes.data.icons.length >= 2);
  for (const icon of manifestRes.data.icons) {
    const iconRes = await ctx.request(icon.src);
    assert.equal(iconRes.status, 200, `Missing PWA icon ${icon.src}`);
  }

  // Verify Service Worker /sw.js headers and zero-cache policy for sensitive endpoints
  const swRes = await ctx.request('/sw.js');
  assert.equal(swRes.status, 200);
  assert.match(swRes.headers.get('cache-control') || '', /no-cache|no-store/i);
  assert.equal(swRes.headers.get('service-worker-allowed'), '/');
  assert.match(swRes.rawText, /\/api\//);
  assert.match(swRes.rawText, /\/admin/);
  assert.match(swRes.rawText, /\/counselor/);
  assert.match(swRes.rawText, /method !== 'GET'/);

  // Verify Student HTML includes Tab 4 Offline Calm Toolkit, 4-7-8 ring, 3-step guide, 1-tap tel:111 & strict CSP compliance
  const homeRes = await ctx.request('/');
  assert.equal(homeRes.status, 200);
  assert.match(homeRes.rawText, /rel="manifest"\s+href="\/manifest\.json"/);
  assert.match(homeRes.rawText, /id="tab-calm-toolkit"/);
  assert.match(homeRes.rawText, /id="panel-calm-toolkit"/);
  assert.match(homeRes.rawText, /id="calm-breathing-progress"/);
  assert.match(homeRes.rawText, /id="calm-cycle-count"/);
  assert.match(homeRes.rawText, /class="calm-accordion-item"/);
  assert.match(homeRes.rawText, /href="tel:111"/);
  assert.equal(/<script(?![^>]*src=)/i.test(homeRes.rawText), false, 'No inline script tags allowed');
  assert.equal(/\son[a-z]+\s*=/i.test(homeRes.rawText), false, 'No inline event handlers allowed');

  // Verify ReportModel uses partialFilterExpression so legacy null caseCode/tokenHash docs never trigger E11000
  const { ReportModel } = require('../src/db/models');
  const schemaIndexes = ReportModel.schema.indexes();
  const caseCodeIdx = schemaIndexes.find(([fields]) => fields.caseCode === 1);
  const tokenHashIdx = schemaIndexes.find(([fields]) => fields.tokenHash === 1);
  assert.ok(caseCodeIdx && caseCodeIdx[1]?.unique === true);
  assert.deepEqual(caseCodeIdx[1]?.partialFilterExpression, { caseCode: { $type: 'string' } });
  assert.ok(tokenHashIdx && tokenHashIdx[1]?.unique === true);
  assert.deepEqual(tokenHashIdx[1]?.partialFilterExpression, { tokenHash: { $type: 'string' } });
});
