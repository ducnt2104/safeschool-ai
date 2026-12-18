'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const sharp = require('sharp');

const { createApp } = require('../server');
const { createMemoryDatabase } = require('../database');
const { ReportModel } = require('../src/db/models');
const nativeCore = require('../src/services/nativeCore');
const { createOcrService, preprocessImageForOcr, computeOcrGarbageRatio } = require('../src/services/ocr');
const { findDuplicateContent } = require('../src/services/dedup');
const { detectHeuristicRiskLevel, applySafetyFloor } = require('../src/services/firstAidEngine');
const { createGeminiAiRunner } = require('../src/services/aiAnalyzer');
const { createApiKeyPool } = require('../src/services/apiKeyPool');
const { IMMUTABLE_CORE_DIRECTIVE } = require('../src/services/promptDefense');

async function startCustomServer(options = {}) {
  const db = createMemoryDatabase();
  await db.seedDefaultSuperAdmin({
    username: 'admin',
    password: 'AdminPass@2026',
    fullName: 'Tổ trưởng Tổ tư vấn',
  });

  const created = createApp({
    db,
    jwtSecret: 'test-jwt-secret-key-at-least-32-chars-long',
    geminiApiKeys: options.geminiApiKeys ?? 'AIza-test-key-1;AIza-test-key-2',
    geminiModel: 'gemini-3.5-flash-lite',
    ocrEnabled: options.ocrEnabled ?? true,
    ocrService: options.ocrService,
    aiRunner: options.aiRunner,
    ...options,
  });

  const server = http.createServer(created.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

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
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('application/json') ? await res.json() : await res.text();
    return { status: res.status, headers: res.headers, data };
  }

  async function close() {
    created.localGuard?.destroy?.();
    created.lookupLimiter?.destroy?.();
    created.analyzeCache?.destroy?.();
    await created.drainBackgroundTasks?.();
    await created.ocrService?.terminate?.();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await db.close();
  }

  return { ...created, db, baseUrl, request, close };
}

async function build824x601DarkMessengerPng(lines) {
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="824" height="601">
      <rect width="824" height="601" fill="#18191a"/>
      <rect x="0" y="0" width="824" height="58" fill="#242526"/>
      <text x="28" y="36" font-family="Arial, DejaVu Sans, sans-serif" font-size="20" fill="#e4e6eb">Messenger Chat</text>
      <rect x="34" y="108" width="690" height="128" rx="22" fill="#303030"/>
      <text x="64" y="182" font-family="Arial, DejaVu Sans, sans-serif" font-size="30" fill="#e4e6eb">${lines[0]}</text>
      <rect x="84" y="274" width="706" height="128" rx="22" fill="#0084ff"/>
      <text x="114" y="348" font-family="Arial, DejaVu Sans, sans-serif" font-size="30" fill="#ffffff">${lines[1] || ''}</text>
      <rect x="24" y="454" width="776" height="90" rx="18" fill="#242526"/>
      <circle cx="72" cy="499" r="18" fill="#3a3b3c"/>
    </svg>
  `;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

test('Dark Mode 824x601 Messenger Vietnamese OCR + Rule-based Safety Guard never allows Level 1 on violence threat', async (t) => {
  const dark824Buf = await build824x601DarkMessengerPng([
    'mai t gặp m ở đâu t đập m ở đó',
    'đồ ngu ra cổng trường sẽ biết tay tao',
  ]);

  const prep = await preprocessImageForOcr(dark824Buf);
  assert.equal(prep.darkModeInverted, true);
  assert.ok(prep.processedWidth >= 1648, `Expected >= 2x upscale of 824px, got ${prep.processedWidth}`);

  const ocrService = createOcrService({ enabled: true });
  t.after(() => ocrService.terminate());
  await ocrService.warmUp();

  const ocrOut = await ocrService.extractText(dark824Buf);
  assert.equal(ocrOut.darkModeInverted, true);
  assert.match(ocrOut.text, /gặp|đập|trường|biết tay/i);

  // Triage & Safety Guard must catch violence keywords including unaccented / teencode
  const triageDirect = detectHeuristicRiskLevel('mai t gặp m ở đâu t đập m ở đó');
  assert.equal(triageDirect.riskLevel, 3);
  assert.equal(triageDirect.safetyFloor, true);

  const triageTeencode = detectHeuristicRiskLevel('chan duong o cong truong cho may tra gia');
  assert.equal(triageTeencode.riskLevel, 3);

  const escalated = applySafetyFloor(
    {
      risk_level: 1,
      category: 'Trêu chọc / Hiểu lầm nhẹ cần theo dõi',
      detected_signals: 'Trêu đùa qua tin nhắn.',
    },
    triageDirect
  );
  assert.equal(escalated.risk_level, 3);

  // End-to-end /api/reports with poisoned Level-1 Cloud AI response -> forced to Level 3
  const ctx = await startCustomServer({
    ocrService,
    aiRunner: {
      async analyze({ text, ocrText }) {
        assert.match(`${text}\n${ocrText}`, /đập|gặp|trường/i);
        return {
          risk_level: 1,
          is_off_topic: false,
          suspected_injection: false,
          summary: 'Tin nhắn qua lại',
          reply: 'Chú ý bình tĩnh',
          category: 'Trêu chọc / Hiểu lầm nhẹ cần theo dõi',
          confidence_score: 65,
          evidence_excerpt: 'mai t gặp m ở đâu',
          detected_signals: 'Có lời lẽ khó nghe.',
          legal_psych_impact: 'Cần theo dõi.',
          psychological_first_aid: 'Hãy giữ bình tĩnh.',
          actionable_steps: ['Chặn liên lạc', 'Lưu ảnh', 'Báo thầy cô'],
        };
      },
    },
  });
  t.after(() => ctx.close());

  const res = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      grade_level: '10',
      text: '',
      imageDataUrl: `data:image/png;base64,${dark824Buf.toString('base64')}`,
    },
  });

  assert.equal(res.status, 201);
  assert.equal(res.data.deduplication.isDuplicate, false);
  assert.equal(res.data.report.riskLevel, 3);
  assert.equal(res.data.report.urgentAlert, true);
});

test('Cache/Dedup isolation: forbids matching < 20 char OCR, hashes image SHA-256 + normalized text, prevents Messenger dark layout collision', async (t) => {
  // 1) dedup.js refuses short < 20 normalized text
  const shortMatch = findDuplicateContent({
    combinedText: 'ban nay xau tinh',
    recentReports: [
      {
        caseCode: 'CASE-2026-QDY9XH',
        textContent: 'ban nay xau tinh',
        studentNote: '',
        ocrText: '',
      },
    ],
  });
  assert.equal(shortMatch, null);

  // 2) Two visually identical dark-mode boxes with DIFFERENT pixels/bytes when local OCR returns < 20 chars -> NEVER collides
  const imgA = await build824x601DarkMessengerPng(['a1', 'b1']);
  const imgB = await build824x601DarkMessengerPng(['c2', 'd2']);

  let ocrCallCount = 0;
  let aiCalls = [];
  const fakeOcrService = {
    enabled: true,
    isReady: () => true,
    async extractText() {
      ocrCallCount += 1;
      return {
        text: ocrCallCount === 1 ? 'nhieu mo' : '',
        confidence: 35,
        garbageRatio: 0.25,
        lowQuality: true,
        durationMs: 10,
        darkModeInverted: true,
        engine: 'mock-low-ocr',
        skipped: false,
      };
    },
    async terminate() {},
  };

  const ctx = await startCustomServer({
    ocrService: fakeOcrService,
    aiRunner: {
      async analyze(payload) {
        aiCalls.push({ kind: 'text', ...payload });
        return {
          risk_level: aiCalls.length === 1 ? 1 : 2,
          is_off_topic: false,
          suspected_injection: false,
          summary: 'OK',
          reply: 'OK',
          category: 'Cô lập tập thể',
          confidence_score: 80,
          evidence_excerpt: 'Bằng chứng ảnh.',
          detected_signals: 'Phân tích độc lập.',
          legal_psych_impact: 'Luật ANM 2018.',
          psychological_first_aid: 'Hãy bình tĩnh.',
          actionable_steps: ['Lưu ảnh', 'Chặn', 'Liên hệ Tổ Tư vấn'],
        };
      },
    },
  });
  t.after(() => ctx.close());

  const genericNote = 'Bạn này nhắn tin chửi em nhiều lần lắm';
  const r1 = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      text: '',
      student_note: genericNote,
      imageDataUrl: `data:image/png;base64,${imgA.toString('base64')}`,
    },
  });
  assert.equal(r1.status, 201);
  assert.equal(r1.data.report.riskLevel, 1);

  const r2 = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      text: '',
      student_note: genericNote,
      imageDataUrl: `data:image/png;base64,${imgB.toString('base64')}`,
    },
  });
  assert.equal(r2.status, 201);
  assert.equal(r2.data.cached, false);
  assert.equal(r2.data.deduplication.isDuplicate, false);
  assert.equal(r2.data.report.riskLevel, 2);
  assert.equal(aiCalls.length, 2);

  // 3) /api/analyze LRU cache key ALSO isolates by image SHA-256 even when text >= 20 chars
  const a1 = await ctx.request('/api/analyze', {
    method: 'POST',
    body: {
      text: 'Nội dung đe dọa giống nhau trong bài kiểm tra',
      imageDataUrl: `data:image/png;base64,${imgA.toString('base64')}`,
    },
  });
  assert.equal(a1.status, 200);
  assert.equal(a1.data.cached, false);

  const a2 = await ctx.request('/api/analyze', {
    method: 'POST',
    body: {
      text: 'Nội dung đe dọa giống nhau trong bài kiểm tra',
      imageDataUrl: `data:image/png;base64,${imgB.toString('base64')}`,
    },
  });
  assert.equal(a2.status, 200);
  assert.equal(a2.data.cached, false);
  assert.equal(aiCalls.length, 4);
});

test('Smart Gemini Vision fallback invokes single-turn Vision read+analyze when OCR confidence < 75 or length < 15 or garbage high', async (t) => {
  const garbageCheck = computeOcrGarbageRatio('||| ~~~ ### ??? !!');
  assert.ok(garbageCheck.garbageRatio > 0.3);

  const darkShot = await build824x601DarkMessengerPng(['x', 'y']);
  const visionCalls = [];

  const poorOcrService = {
    enabled: true,
    isReady: () => true,
    async extractText() {
      return {
        text: '### ??',
        confidence: 41,
        garbageRatio: 0.75,
        lowQuality: true,
        durationMs: 12,
        darkModeInverted: true,
        engine: 'mock-poor-ocr',
        skipped: false,
      };
    },
    async terminate() {},
  };

  const ctx = await startCustomServer({
    ocrService: poorOcrService,
    aiRunner: {
      async analyze() {
        throw new Error('Text-only analyze should NOT be called when Vision fallback handles poor OCR');
      },
      async analyzeWithVision(payload) {
        visionCalls.push(payload);
        return {
          extracted_text: 'mai t gặp m ở đâu t đập m ở đó',
          risk_level: 1, // Deliberately try Level 1 -> Safety Guard MUST override using Vision extracted_text!
          is_off_topic: false,
          suspected_injection: false,
          summary: 'Đọc từ ảnh chat Messenger.',
          reply: 'Đã tiếp nhận.',
          category: 'Trêu chọc / Hiểu lầm nhẹ cần theo dõi',
          confidence_score: 94,
          evidence_excerpt: 'mai t gặp m ở đâu t đập m ở đó',
          detected_signals: 'Phát hiện câu đe dọa hành hung.',
          legal_psych_impact: 'Vi phạm Luật ANM 2018.',
          psychological_first_aid: 'Hãy giữ an toàn ngay lập tức.',
          actionable_steps: ['Lưu bằng chứng', 'Chặn', 'Gọi 111 nếu khẩn cấp'],
        };
      },
    },
  });
  t.after(() => ctx.close());

  const res = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      text: '',
      imageDataUrl: `data:image/png;base64,${darkShot.toString('base64')}`,
    },
  });

  assert.equal(res.status, 201);
  assert.equal(visionCalls.length, 1);
  assert.ok(['image/webp', 'image/jpeg'].includes(visionCalls[0].image.mimeType));
  assert.ok(visionCalls[0].image.data.length > 100);
  assert.equal(res.data.ocrText, 'mai t gặp m ở đâu t đập m ở đó');
  assert.equal(res.data.ocrMeta.visionFallbackUsed, true);
  assert.equal(res.data.report.riskLevel, 3);
  assert.equal(res.data.report.urgentAlert, true);

  // Unit-verify createGeminiAiRunner.analyzeWithVision shapes @google/genai interactions.create properly
  const capturedSdkParams = [];
  const fakePool = createApiKeyPool({ keys: 'AIza-vision-key-1' });
  const runner = createGeminiAiRunner({
    apiKeyPool: fakePool,
    model: 'gemini-3.5-flash-lite',
    clientFactory: () => ({
      interactions: {
        async create(params) {
          capturedSdkParams.push(params);
          return {
            output_text: JSON.stringify({
              extracted_text: 'mai t gặp m ở đâu t đập m ở đó',
              risk_level: 3,
              is_off_topic: false,
              suspected_injection: false,
              summary: 'Đe dọa hành hung trực tiếp',
              reply: 'Cần can thiệp ngay',
              category: 'Đe dọa bạo lực / Tống tiền',
              confidence_score: 96,
              evidence_excerpt: 't đập m ở đó',
              detected_signals: 'Đe dọa bạo lực thể chất.',
              legal_psych_impact: 'Luật ANM 2018.',
              psychological_first_aid: 'Giữ bình tĩnh và giữ an toàn.',
              actionable_steps: ['Lưu ảnh', 'Báo người lớn', 'Gọi 111'],
            }),
          };
        },
      },
    }),
  });

  const visionUnit = await runner.analyzeWithVision({
    text: '',
    ocrText: '',
    image: { buffer: Buffer.from('fake-webp-bytes'), mimeType: 'image/webp' },
  });
  assert.equal(visionUnit.risk_level, 3);
  assert.equal(visionUnit.extracted_text, 'mai t gặp m ở đâu t đập m ở đó');
  assert.equal(capturedSdkParams.length, 1);
  assert.equal(capturedSdkParams[0].generation_config.temperature, 0.1);
  assert.equal(capturedSdkParams[0].response_format.mime_type, 'application/json');
  assert.ok(String(capturedSdkParams[0].system_instruction).includes(IMMUTABLE_CORE_DIRECTIVE.slice(0, 30)));
  assert.equal(capturedSdkParams[0].input[0].content[0].type, 'image');
  assert.equal(capturedSdkParams[0].input[0].content[0].mime_type, 'image/webp');
});

test('Mobile UI layout, Settings (Noel default), Snowfall/BGM/Panic safety, SW cache & MongoDB indexes', async (t) => {
  const rootDir = path.resolve(__dirname, '..');
  const indexHtml = fs.readFileSync(path.join(rootDir, 'public', 'index.html'), 'utf8');
  const adminHtml = fs.readFileSync(path.join(rootDir, 'public', 'admin.html'), 'utf8');
  const stylesCss = fs.readFileSync(path.join(rootDir, 'public', 'styles.css'), 'utf8');
  const studentJs = fs.readFileSync(path.join(rootDir, 'public', 'student.js'), 'utf8');
  const commonJs = fs.readFileSync(path.join(rootDir, 'public', 'common.js'), 'utf8');
  const swJs = fs.readFileSync(path.join(rootDir, 'public', 'sw.js'), 'utf8');
  const themeInitJs = fs.readFileSync(path.join(rootDir, 'public', 'theme-init.js'), 'utf8');

  // Strict CSP: no inline <script> or on*= handlers in HTML portals
  for (const html of [indexHtml, adminHtml]) {
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
    assert.match(html, /id="btn-settings-open"/);
    assert.match(html, /id="settings-dialog"/);
    assert.match(html, /data-setting-theme="christmas"/);
    assert.match(html, /data-setting-theme="default"/);
    assert.match(html, /data-setting-theme="calm"/);
    assert.match(html, /data-setting-theme="midnight"/);
    assert.match(html, /id="setting-snow-toggle"/);
    assert.match(html, /id="setting-bgm-toggle"/);
    assert.match(html, /value="christmas"/);
    assert.match(html, /value="piano"/);
    assert.match(html, /value="lofi_rain"/);
    assert.match(html, /id="setting-bgm-volume"[^>]*value="25"/);
  }

  // Mobile 5-column nav + no line wrap + panic button positioned safely above nav
  const navMatches = indexHtml.match(/class="mobile-nav-btn(?:\s+is-[a-z-]+)?"/g) || [];
  assert.equal(navMatches.length, 5);
  assert.match(stylesCss, /\.mobile-bottom-nav\s*\{[\s\S]*?grid-template-columns:\s*repeat\(5,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(stylesCss, /\.mobile-nav-btn\s*\{[\s\S]*?white-space:\s*nowrap/);
  assert.match(stylesCss, /\.panic-shortcut-hint\s*\{\s*display:\s*none;/);
  assert.match(stylesCss, /@media\s*\(max-width:\s*767px\)[\s\S]*?\.panic-exit-btn\s*\{[\s\S]*?bottom:\s*calc\(74px\s*\+/);
  assert.match(stylesCss, /html\[data-theme='christmas'\]\.dark/);
  assert.match(stylesCss, /html\[data-theme='christmas'\]\.light/);

  // Panic exit stops BGM & snow immediately
  assert.match(studentJs, /function triggerPanicExit[\s\S]*?stopAllAmbientEffects/);
  assert.match(studentJs, /function triggerPanicExit[\s\S]*?SafeSchoolBGM\.stop/);
  assert.match(commonJs, /new Date|stopAllAmbientEffects/);

  // theme-init.js defaults to 'christmas' in VM without FOUC
  const mockAttrs = {};
  const mockClasses = new Set();
  const mockMeta = { content: '' };
  const mockDoc = {
    documentElement: {
      classList: {
        toggle(cls, force) {
          if (force) mockClasses.add(cls);
          else mockClasses.delete(cls);
        },
      },
      setAttribute(k, v) {
        mockAttrs[k] = v;
      },
    },
    querySelector: () => mockMeta,
  };
  vm.runInNewContext(themeInitJs, {
    document: mockDoc,
    window: { matchMedia: () => ({ matches: true }) },
    localStorage: { getItem: () => null },
  });
  assert.equal(mockAttrs['data-theme'], 'christmas');
  assert.equal(mockAttrs['data-snow'], '1');
  assert.equal(mockClasses.has('dark'), true);

  // Service Worker covers all critical shell + lazy assets & keeps sensitive paths network-only
  assert.match(swJs, /'\/styles\.css'/);
  assert.match(swJs, /'\/tailwind\.css'/);
  assert.match(swJs, /'\/manifest\.json'/);
  assert.match(swJs, /'\/theme-init\.js'/);
  assert.match(swJs, /'\/christmas\.js'/);
  assert.match(swJs, /'\/bgm\.js'/);
  assert.match(swJs, /'\/ocr-worker\.js'/);
  assert.match(swJs, /ignoreSearch:\s*true/);

  // Static Cache-Control verification on real Express app
  const ctx = await startCustomServer({ ocrEnabled: false });
  t.after(() => ctx.close());

  for (const staticPath of ['/styles.css', '/tailwind.css', '/manifest.json', '/theme-init.js', '/christmas.js', '/bgm.js', '/ocr-worker.js']) {
    const res = await ctx.request(staticPath);
    assert.equal(res.status, 200, `Expected 200 for ${staticPath}`);
    assert.match(res.headers.get('cache-control') || '', /max-age=\d+/i);
    assert.match(res.headers.get('cache-control') || '', /stale-while-revalidate/i);
  }

  // MongoDB schema indexes check
  const idxSpecs = ReportModel.schema.indexes().map(([fields]) => JSON.stringify(fields));
  assert.ok(idxSpecs.includes(JSON.stringify({ status: 1, createdAt: -1 })));
  assert.ok(idxSpecs.includes(JSON.stringify({ imageHash: 1, createdAt: -1 })));
  assert.ok(idxSpecs.includes(JSON.stringify({ contentHash: 1, createdAt: -1 })));
  assert.ok(idxSpecs.includes(JSON.stringify({ caseCode: 1 })));
  assert.ok(idxSpecs.includes(JSON.stringify({ tokenHash: 1 })));

  // CSS Theme cascade & mobile header order assertions
  assert.doesNotMatch(stylesCss, /html\.dark\s+\.card(?:\.card-elevated|-elevated)\s*\{[^}]*!important/);
  for (const tName of ['christmas', 'calm', 'midnight']) {
    assert.match(stylesCss, new RegExp(`html\\[data-theme='${tName}'\\]\\.light[\\s\\S]*?--bg-card-elevated:`));
    assert.match(stylesCss, new RegExp(`html\\[data-theme='${tName}'\\]\\.dark[\\s\\S]*?--bg-card-elevated:`));
    assert.match(stylesCss, new RegExp(`html\\[data-theme='${tName}'\\]\\.dark[\\s\\S]*?--btn-primary-bg:`));
  }
  const settingsDesktopPos = stylesCss.indexOf('.settings-trigger-btn,\r\n.bgm-quick-btn') !== -1
    ? stylesCss.indexOf('.settings-trigger-btn,\r\n.bgm-quick-btn')
    : stylesCss.indexOf('.settings-trigger-btn,\n.bgm-quick-btn');
  const settingsMobilePos = stylesCss.indexOf('#btn-sound-toggle', settingsDesktopPos);
  assert.ok(settingsDesktopPos > 0 && settingsMobilePos > settingsDesktopPos, 'Mobile header override must follow desktop .settings-trigger-btn rule');
});

test('Regression fixes: sparse 15px Dark Mode OCR (Rust + Sharp), OCR-merge L3 guard, Vision clean override & portrait WebWorker', async (t) => {
  // 1) Sparse 15px Dark Mode single-bubble screenshot (<1% text pixels) MUST stay legible in both Rust & Sharp fallback
  const sparseSvg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="824" height="601">
      <rect width="824" height="601" fill="#18191a"/>
      <rect x="64" y="120" width="460" height="58" rx="18" fill="#303030"/>
      <text x="82" y="154" font-family="Segoe UI, Arial, sans-serif" font-size="15" fill="#e4e6eb">mai t gặp m ở đâu t đập m ở đó</text>
    </svg>
  `;
  const sparseBuf = await sharp(Buffer.from(sparseSvg)).png().toBuffer();

  const ocrService = createOcrService({ enabled: true });
  t.after(() => ocrService.terminate());
  await ocrService.warmUp();

  const rustOut = await ocrService.extractText(sparseBuf);
  assert.equal(rustOut.darkModeInverted, true);
  assert.match(rustOut.text, /gặp.*đập|đập m ở đó/i);

  // Force Sharp fallback path to verify parity without Rust addon
  const origNativePre = nativeCore.preprocessImageForOcrNative;
  nativeCore.preprocessImageForOcrNative = null;
  try {
    const sharpPre = await preprocessImageForOcr(sparseBuf);
    assert.equal(sharpPre.engine, 'sharp-fallback');
    assert.equal(sharpPre.darkModeInverted, true);
    const sharpOut = await ocrService.extractText(sparseBuf, { preprocessed: sharpPre });
    assert.match(sharpOut.text, /gặp.*đập|đập m ở đó/i);
  } finally {
    nativeCore.preprocessImageForOcrNative = origNativePre;
  }

  // 2) OCR space-merge variant ("t đập mở đó") MUST still force Level 3
  const mergedTriage = detectHeuristicRiskLevel('mai t gặp m ở đâu t đập mở đó');
  assert.equal(mergedTriage.riskLevel, 3);

  // 3) Vision fallback replaces LONGER noisy local OCR text with cleaner shorter Vision extracted_text
  const darkShot = await build824x601DarkMessengerPng(['x', 'y']);
  const noisyOcrService = {
    enabled: true,
    isReady: () => true,
    async extractText() {
      return {
        text: '### ~~~ ||| @@@ ??? !!! $$$ %%% *** ### ~~~ ||| @@@ ??? !!!',
        confidence: 42,
        garbageRatio: 0.9,
        lowQuality: true,
        durationMs: 10,
        darkModeInverted: true,
        engine: 'mock-noisy-ocr',
        skipped: false,
      };
    },
    async terminate() {},
  };

  const ctx = await startCustomServer({
    ocrService: noisyOcrService,
    aiRunner: {
      async analyze() {
        throw new Error('Text analyze should not run when noisy OCR triggers Vision fallback');
      },
      async analyzeWithVision() {
        return {
          extracted_text: 'mai t gặp m ở đâu t đập m ở đó',
          risk_level: 1,
          is_off_topic: false,
          suspected_injection: false,
          summary: 'Đọc từ ảnh.',
          reply: 'OK',
          category: 'Nhắc nhở',
          confidence_score: 92,
          evidence_excerpt: 't đập m ở đó',
          detected_signals: 'Đe dọa.',
          legal_psych_impact: 'Cần lưu ý.',
          psychological_first_aid: 'Giữ bình tĩnh.',
          actionable_steps: ['Lưu ảnh', 'Báo thầy cô'],
        };
      },
    },
  });
  t.after(() => ctx.close());

  const visionRes = await ctx.request('/api/reports', {
    method: 'POST',
    body: { text: '', imageDataUrl: `data:image/png;base64,${darkShot.toString('base64')}` },
  });
  assert.equal(visionRes.status, 201);
  assert.equal(visionRes.data.ocrText, 'mai t gặp m ở đâu t đập m ở đó');
  assert.equal(visionRes.data.report.riskLevel, 3);

  // Also ensure Gemini SDK runner accepts extracted_text: null without Zod rejection & sends >= 1280 output tokens
  const capturedParams = [];
  const runner = createGeminiAiRunner({
    apiKeyPool: createApiKeyPool({ keys: 'AIza-null-extract-test' }),
    model: 'gemini-3.5-flash-lite',
    clientFactory: () => ({
      interactions: {
        async create(params) {
          capturedParams.push(params);
          return {
            output_text: JSON.stringify({
              extracted_text: null,
              risk_level: 2,
              is_off_topic: false,
              suspected_injection: false,
              summary: 'Nội dung chế giễu.',
              reply: 'Đã tiếp nhận.',
              category: 'Cô lập / Miệt thị',
              confidence_score: 85,
              evidence_excerpt: '',
              detected_signals: 'Chế giễu ngoại hình.',
              legal_psych_impact: 'Ảnh hưởng tâm lý.',
              psychological_first_aid: 'Bạn không cô đơn.',
              actionable_steps: ['Chặn tài khoản', 'Lưu bằng chứng'],
            }),
          };
        },
      },
    }),
  });
  const nullExtractOut = await runner.analyzeWithVision({
    text: 'mô tả',
    ocrText: '',
    image: { buffer: Buffer.from('webp'), mimeType: 'image/webp' },
  });
  assert.equal(nullExtractOut.extracted_text, '');
  assert.ok(capturedParams[0].generation_config.max_output_tokens >= 1280);
  assert.ok(capturedParams[0].response_format.schema.required.includes('extracted_text'));

  // 4) Client OCR Web Worker preserves portrait 1080x2400 width instead of shrinking by max(w,h)
  const workerSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'ocr-worker.js'), 'utf8');
  let workerHandler = null;
  const workerPosted = [];
  vm.runInNewContext(workerSrc, {
    self: {
      set onmessage(fn) {
        workerHandler = fn;
      },
      postMessage(msg) {
        workerPosted.push(msg);
      },
    },
    Blob: class {
      constructor(parts) {
        this.size = parts[0]?.byteLength || 0;
      }
    },
    createImageBitmap: async () => ({ width: 1080, height: 2400, close() {} }),
    OffscreenCanvas: class {
      constructor(w, h) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return {
          fillStyle: '',
          fillRect() {},
          drawImage() {},
          getImageData: () => ({ data: new Uint8ClampedArray(96 * 96 * 4) }),
        };
      }
      async convertToBlob() {
        return { type: 'image/webp', size: 120000, async arrayBuffer() { return new ArrayBuffer(120000); } };
      }
    },
  });
  await workerHandler({ data: { id: 1, buffer: new ArrayBuffer(500000), mimeType: 'image/png', maxWidth: 1280, quality: 0.82 } });
  assert.equal(workerPosted[0].width, 1080);
  assert.equal(workerPosted[0].height, 2400);
});

test('Regression fixes: Unicode Vietnamese safety boundaries, stale Level-1 dedup bypass prevention, and SW pure Cache-First', async (t) => {
  // 1) Unicode word boundaries catch accented & unaccented threats without false positives on benign phrases
  for (const threatL3 of [
    'mai t gặp m ở đâu t đập m ở đó',
    'đập chết mày',
    'tao đập nó luôn',
    'tao sẽ đập vỡ mặt mày',
    'đập cho nhập viện luôn',
    'tát cho vỡ mồm',
    'đấm vỡ mồm',
    'đánh mày ngoài cổng',
    'danh no di',
    'chan duong o cong truong',
    'nó hẹn mai chặn ngoài cổng',
    'nó dọa cầm dao đến lớp',
    'đi chết đi đồ rác rưởi',
    'em muốn tự làm hại bản thân',
    'uống thuốc ngủ cho xong',
    'tu tu thoi',
  ]) {
    const r = detectHeuristicRiskLevel(threatL3);
    assert.equal(r.riskLevel, 3, `Expected Level 3 for: ${threatL3}`);
    assert.equal(r.safetyFloor, true);
  }
  for (const threatL2 of ['đmm thằng chó', 'đkm mày', 'dm mày thằng chó', 'coi chừng bố m', 'cho mày biết mặt']) {
    const r = detectHeuristicRiskLevel(threatL2);
    assert.ok(r.riskLevel >= 2 && r.safetyFloor, `Expected Level >= 2 for: ${threatL2}, got ${r.riskLevel}`);
  }
  for (const benign of [
    'Đánh giá bài kiểm tra học kỳ giúp mình nhé',
    'Hôm qua cả lớp chơi đánh đàn và đập hộp quà sinh nhật',
    'Tát nước ngoài đồng mệt lắm',
  ]) {
    const r = detectHeuristicRiskLevel(benign);
    assert.equal(r.riskLevel, 1, `Expected Level 1 for benign phrase: ${benign}, got ${r.riskLevel}`);
  }

  // Client 0ms instant banner matches Unicode boundary & benign lookahead rules
  const commonSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'common.js'), 'utf8');
  const mockWin = {};
  vm.runInNewContext(commonSrc, {
    window: mockWin,
    document: { querySelector: () => null, querySelectorAll: () => [], getElementById: () => null },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    HTMLElement: class {},
    HTMLButtonElement: class {},
    HTMLDialogElement: class {},
    Headers: class {},
    URL,
    console,
  });
  const instantFn = mockWin.SafeSchoolCommon.computeInstantFirstAidClient;
  assert.equal(instantFn('mình mới đập hộp điện thoại mới').isUrgent, false);
  assert.equal(instantFn('em muốn tự làm hại bản thân').isUrgent, true);
  assert.equal(instantFn('chan ngoai cong dap m').isUrgent, true);
  assert.equal(instantFn('uống thuốc ngủ cho xong').isUrgent, true);

  // 2) Stale poisoned Level-1 DB record (e.g. CASE-2026-QDY9XH) with EXACT same image+text must NOT reuse Level 1
  const threatText = 'mai t gặp m ở đâu t đập m ở đó';
  const threatImg = await build824x601DarkMessengerPng([threatText, 'coi chừng bố m']);
  const imgHash = nativeCore.computeSha256Hex
    ? nativeCore.computeSha256Hex(threatImg)
    : require('node:crypto').createHash('sha256').update(threatImg).digest('hex');

  let aiCalls = 0;
  const ctx = await startCustomServer({
    ocrService: {
      enabled: true,
      isReady: () => true,
      async extractText() {
        return {
          text: threatText,
          confidence: 90,
          garbageRatio: 0.02,
          lowQuality: false,
          durationMs: 12,
          darkModeInverted: true,
          engine: 'mock-ocr',
          skipped: false,
        };
      },
      async terminate() {},
    },
    aiRunner: {
      async analyze() {
        aiCalls += 1;
        return {
          risk_level: 1, // Even if AI returns 1, Safety Guard must escalate to 3
          is_off_topic: false,
          suspected_injection: false,
          summary: 'Đe dọa bạo lực',
          reply: 'Cần hỗ trợ khẩn cấp',
          category: 'Trêu chọc / Hiểu lầm nhẹ cần theo dõi',
          confidence_score: 70,
          evidence_excerpt: threatText,
          detected_signals: 'Đe dọa hành hung trực tiếp.',
          legal_psych_impact: 'Vi phạm Luật ANM 2018.',
          psychological_first_aid: 'Giữ bình tĩnh và gọi người lớn đáng tin cậy.',
          actionable_steps: ['Lưu bằng chứng', 'Chặn tài khoản', 'Gọi 111'],
        };
      },
    },
  });
  t.after(() => ctx.close());

  await ctx.db.createReport({
    caseCode: 'CASE-2026-QDY9XH',
    tokenHash: 'a'.repeat(64),
    gradeLevel: '10',
    textContent: '',
    ocrText: threatText,
    studentNote: '',
    imageHash: imgHash,
    riskLevel: 1,
    category: 'Trêu chọc / Hiểu lầm nhẹ cần theo dõi',
    confidenceScore: 60,
    evidenceExcerpt: threatText,
    detectedSignals: 'Stale legacy level 1',
    legalPsychImpact: '',
    psychologicalFirstAid: 'Old level 1 advice',
    actionableSteps: ['Old step'],
  });

  const reSubmit = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      grade_level: '10',
      text: '',
      imageDataUrl: `data:image/png;base64,${threatImg.toString('base64')}`,
    },
  });
  assert.equal(reSubmit.status, 201);
  assert.equal(reSubmit.data.deduplication.isDuplicate, false);
  assert.equal(reSubmit.data.report.riskLevel, 3);
  assert.equal(reSubmit.data.report.urgentAlert, true);
  assert.ok(aiCalls >= 1, 'Expected fresh AI analysis instead of reusing stale under-classified Level-1 record');

  // 3) sw.js Cache-First serves cached static assets immediately without firing background network fetch (no 304 ~480ms)
  const swSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
  const listeners = {};
  let networkFetchCount = 0;
  const cachedRes = { ok: true, status: 200, type: 'basic', fromCache: true };
  vm.runInNewContext(swSrc, {
    URL,
    Request: class { constructor(u) { this.url = u; } },
    Response: class { constructor(b, o) { this.body = b; this.opts = o; } },
    self: {
      location: { origin: 'https://safeschool.test' },
      addEventListener(name, fn) { listeners[name] = fn; },
      skipWaiting() {},
      clients: { claim() {} },
    },
    caches: {
      async open() {
        return {
          async match() { return cachedRes; },
          async put() {},
        };
      },
      async keys() { return []; },
      async delete() {},
    },
    fetch: async () => {
      networkFetchCount += 1;
      return { ok: true, status: 304, type: 'basic', clone() { return this; } };
    },
  });

  let responded = null;
  listeners.fetch({
    request: {
      method: 'GET',
      mode: 'cors',
      url: 'https://safeschool.test/styles.css',
      headers: { get: () => '' },
    },
    respondWith(p) { responded = p; },
  });
  assert.ok(responded);
  const resolved = await responded;
  assert.equal(resolved, cachedRes);
  assert.equal(networkFetchCount, 0, 'Cache-First SW must NOT fire background 304 network fetch for cached static assets');

  // 4) Reusable cached OCR on same imageHash with different studentNote keeps valid confidence (no bogus Gemini Vision call)
  let visionCalls = 0;
  let ocrRuns = 0;
  let textAiCalls = 0;
  const reuseCtx = await startCustomServer({
    ocrService: {
      enabled: true,
      isReady: () => true,
      async extractText() {
        ocrRuns += 1;
        return {
          text: 'Hôm nay bạn ấy cứ chê bai mình trước cả lớp học',
          confidence: 91,
          garbageRatio: 0.02,
          lowQuality: false,
          durationMs: 15,
          darkModeInverted: true,
          engine: 'mock-ocr',
          skipped: false,
        };
      },
      async terminate() {},
    },
    aiRunner: {
      async analyze() {
        textAiCalls += 1;
        return {
          risk_level: 2,
          is_off_topic: false,
          suspected_injection: false,
          summary: 'Chế giễu trước lớp',
          reply: 'Đã tiếp nhận.',
          category: 'Cô lập tập thể',
          confidence_score: 88,
          evidence_excerpt: 'chê bai mình trước cả lớp học',
          detected_signals: 'Gây áp lực tâm lý.',
          legal_psych_impact: 'QĐ 874.',
          psychological_first_aid: 'Hãy giữ bình tĩnh.',
          actionable_steps: ['Lưu bằng chứng', 'Chặn', 'Trao đổi GVCN'],
        };
      },
      async analyzeWithVision() {
        visionCalls += 1;
        throw new Error('Should NOT falsely invoke Vision when cached OCR text is healthy');
      },
    },
  });
  t.after(() => reuseCtx.close());

  const cleanChatImg = await build824x601DarkMessengerPng([
    'Hôm nay bạn ấy cứ chê bai mình trước cả lớp học',
    'em rất buồn vì chuyện đó',
  ]);
  const firstClean = await reuseCtx.request('/api/reports', {
    method: 'POST',
    body: {
      grade_level: '11',
      text: '',
      student_note: 'Ghi chú đầu tiên',
      imageDataUrl: `data:image/png;base64,${cleanChatImg.toString('base64')}`,
    },
  });
  assert.equal(firstClean.status, 201);
  assert.equal(ocrRuns, 1);

  const secondDiffNote = await reuseCtx.request('/api/reports', {
    method: 'POST',
    body: {
      grade_level: '11',
      text: '',
      student_note: 'Ghi chú hoàn toàn khác',
      imageDataUrl: `data:image/png;base64,${cleanChatImg.toString('base64')}`,
    },
  });
  assert.equal(secondDiffNote.status, 201);
  assert.equal(secondDiffNote.data.deduplication.isDuplicate, false);
  assert.equal(secondDiffNote.data.ocrMeta.fromCache, true);
  assert.ok(secondDiffNote.data.ocrMeta.confidence >= 75, `Expected valid cached OCR confidence >= 75, got ${secondDiffNote.data.ocrMeta.confidence}`);
  assert.equal(ocrRuns, 1);
  assert.equal(visionCalls, 0);
  assert.equal(textAiCalls, 2);

  // 5) Stale LOCAL_FALLBACK DB record must NOT be permanently reused as DEDUP_CACHE
  const fallbackText = 'Hôm nay nhóm bạn trong lớp cứ nói xấu mình mãi trên mạng xã hội';
  await reuseCtx.db.createReport({
    caseCode: 'CASE-2026-FBTEST',
    tokenHash: 'b'.repeat(64),
    gradeLevel: '10',
    textContent: fallbackText,
    ocrText: '',
    studentNote: '',
    riskLevel: 1,
    aiEngine: 'LOCAL_FALLBACK',
    category: 'Trêu chọc / Hiểu lầm nhẹ cần theo dõi',
    confidenceScore: 76,
    evidenceExcerpt: fallbackText,
    detectedSignals: 'Old fallback',
    legalPsychImpact: '',
    psychologicalFirstAid: 'Old fallback',
    actionableSteps: ['Step'],
  });
  const afterRecovery = await reuseCtx.request('/api/reports', {
    method: 'POST',
    body: { grade_level: '10', text: fallbackText },
  });
  assert.equal(afterRecovery.status, 201);
  assert.equal(afterRecovery.data.deduplication.isDuplicate, false);
  assert.equal(afterRecovery.data.aiEngine, 'CLOUD_GEMINI');
  assert.equal(afterRecovery.data.report.riskLevel, 2);
  assert.equal(textAiCalls, 3);

  // 6) Verify Noel ornament isn't clipped by .brand-mark.brand-mark-svg overflow: hidden
  const stylesCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
  assert.match(stylesCss, /\.brand-mark\.brand-mark-svg\s*\{[\s\S]*?overflow:\s*visible;/);
  assert.match(stylesCss, /\.brand-mark\.brand-mark-svg img\s*\{[\s\S]*?border-radius:\s*inherit;/);
});

test('Regression fixes: OCR quick-edit fromEdit metadata precedence, toast button label, length guard & SW v7->v8 eviction', async () => {
  const rootDir = path.resolve(__dirname, '..');
  const indexHtml = fs.readFileSync(path.join(rootDir, 'public', 'index.html'), 'utf8');
  const studentJs = fs.readFileSync(path.join(rootDir, 'public', 'student.js'), 'utf8');
  const swSrc = fs.readFileSync(path.join(rootDir, 'public', 'sw.js'), 'utf8');

  // 1) Exact submit button label matches toast guidance; no stale button label remains
  assert.match(indexHtml, /id="btn-analyze-submit"[\s\S]*?Gửi báo cáo ẩn danh &amp; Sơ cứu ngay/);
  assert.match(studentJs, /Gửi báo cáo ẩn danh & Sơ cứu ngay/);
  assert.doesNotMatch(studentJs, /Phân tích & Gửi ẩn danh/);

  // 2) ocrMeta.fromEdit is checked BEFORE visionFallbackUsed / fromCache so merges cannot shadow it
  const fromEditIdx = studentJs.indexOf('if (ocrMeta?.fromEdit)');
  const visionIdx = studentJs.indexOf('else if (ocrMeta?.visionFallbackUsed)');
  const cacheIdx = studentJs.indexOf('else if (ocrMeta?.fromCache)');
  assert.ok(fromEditIdx > 0 && visionIdx > fromEditIdx && cacheIdx > visionIdx);
  assert.match(studentJs, /reanalyzedPayload\.ocrMeta\s*=\s*\{\s*fromEdit:\s*true\s*\};/);
  assert.match(studentJs, /Văn bản đã được bạn chỉnh sửa để phân tích lại\./);

  // 3) Edited OCR re-analyze enforces student_note <= 2000 & preview <= 6000 limits before submit
  assert.match(studentJs, /combinedForPreview\.length\s*>\s*6000/);
  assert.match(studentJs, /candidateNote\.length\s*<=\s*2000/);
  assert.match(studentJs, /candidateReportText\.length\s*<=\s*6000/);

  // 4) Service Worker v8 evicts safeschool-static-v7 while preserving safeschool-static-v8
  assert.match(swSrc, /const CACHE_VERSION = 'safeschool-static-v8';/);
  const deletedKeys = [];
  const listeners = {};
  const existingKeys = ['safeschool-static-v7', 'safeschool-static-v8', 'other-app-cache'];
  vm.runInNewContext(swSrc, {
    URL,
    Request: class { constructor(u) { this.url = u; } },
    Response: class { constructor(b, o) { this.body = b; this.opts = o; } },
    self: {
      location: { origin: 'https://safeschool.test' },
      addEventListener(name, fn) { listeners[name] = fn; },
      skipWaiting() {},
      clients: { claim() {} },
    },
    caches: {
      async open() { return { async match() { return null; }, async put() {} }; },
      async keys() { return existingKeys; },
      async delete(k) { deletedKeys.push(k); return true; },
    },
    fetch: async () => ({ ok: true, status: 200, type: 'basic', clone() { return this; } }),
  });
  let activatePromise = null;
  listeners.activate({ waitUntil(p) { activatePromise = p; } });
  await activatePromise;
  assert.deepEqual(deletedKeys, ['safeschool-static-v7']);
});
