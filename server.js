'use strict';

require('dotenv').config();

const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const { z } = require('zod');

const { connectMongoDatabase } = require('./database');
const { TOKEN_ID_REGEX, ALLOWED_STATUSES, ALLOWED_RISK_LEVELS, ALLOWED_USER_ROLES } = require('./src/db/models');
const { createApiKeyPool, parseGeminiApiKeys } = require('./src/services/apiKeyPool');
const { createOcrService } = require('./src/services/ocr');
const {
  computeSha256,
  computeImageDHash,
  hammingDistanceHex,
  normalizeText,
  computeContentHash,
  tokenizeText,
  findDuplicateImage,
  findDuplicateContent,
} = require('./src/services/dedup');
const { buildFallbackAnalysis, buildInstantChatFirstAid } = require('./src/services/firstAidEngine');
const {
  JWT_EXPIRES_SECONDS,
  resolveJwtSecret,
  hashPassword,
  verifyPassword,
  signAuthToken,
  setAuthCookie,
  clearAuthCookie,
  createLoginRateLimiter,
  createAuthMiddleware,
} = require('./src/services/auth');
const {
  ANALYSIS_RESPONSE_SCHEMA,
  AnalysisResultSchema,
  resolveDefaultModel,
  createGeminiAiRunner,
} = require('./src/services/aiAnalyzer');

const SCHOOL_NAME = 'Trường THPT Tôn Đức Thắng, xã Tà Lài, Thành phố Đồng Nai';
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_STORED_IMAGE_BYTES = 4 * 1024 * 1024;
const ANALYSIS_CACHE_TTL_MS = 30 * 60 * 1000;
const ANALYSIS_CACHE_MAX_ENTRIES = 200;

const AnalyzeRequestSchema = z.object({
  text: z.string().max(6000).optional(),
  imageDataUrl: z.string().max(12 * 1024 * 1024).nullable().optional(),
});

const SubmitReportSchema = z.object({
  grade_level: z.enum(['10', '11', '12', 'ANONYMOUS']).optional().default('ANONYMOUS'),
  text: z.string().max(6000).optional().default(''),
  student_note: z.string().max(2000).optional().default(''),
  imageDataUrl: z.string().max(12 * 1024 * 1024).nullable().optional(),
});

const CreateTicketSchema = z.object({
  grade_level: z.enum(['10', '11', '12', 'ANONYMOUS']).default('ANONYMOUS'),
  reported_text: z.string().max(6000).optional().default(''),
  ocr_text: z.string().max(12000).optional().default(''),
  student_note: z.string().max(2000).optional().default(''),
  evidence_image: z.string().max(6 * 1024 * 1024).nullable().optional(),
  analysis: AnalysisResultSchema,
});

const MessageInputSchema = z.object({
  content: z
    .string()
    .trim()
    .min(1, 'Vui lòng nhập nội dung tin nhắn.')
    .max(4000, 'Tin nhắn tối đa 4.000 ký tự.'),
  askAi: z.boolean().optional().default(false),
});

const StatusUpdateSchema = z.object({
  status: z.enum(ALLOWED_STATUSES),
});

const ChatRequestSchema = z.object({
  message: z
    .string()
    .trim()
    .min(1, 'Vui lòng nhập câu hỏi.')
    .max(2000, 'Câu hỏi tối đa 2.000 ký tự.'),
  previousInteractionId: z.string().max(256).nullable().optional(),
  history: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        text: z.string().max(4000),
      })
    )
    .max(20)
    .optional(),
});

const LoginSchema = z.object({
  username: z
    .string()
    .trim()
    .min(3, 'Vui lòng nhập tên đăng nhập hợp lệ.')
    .max(40),
  password: z
    .string()
    .min(1, 'Vui lòng nhập mật khẩu.')
    .max(128),
});

const CreateUserSchema = z.object({
  username: z
    .string()
    .trim()
    .toLowerCase()
    .min(3, 'Tên đăng nhập tối thiểu 3 ký tự.')
    .max(40)
    .regex(/^[a-z0-9._-]+$/, 'Tên đăng nhập chỉ gồm chữ thường, số, dấu chấm, gạch dưới hoặc gạch ngang.'),
  password: z
    .string()
    .min(6, 'Mật khẩu tối thiểu 6 ký tự.')
    .max(128),
  fullName: z
    .string()
    .trim()
    .min(2, 'Họ tên tối thiểu 2 ký tự.')
    .max(100),
  role: z.enum(ALLOWED_USER_ROLES).default('COUNSELOR'),
});

const UpdateUserSchema = z.object({
  fullName: z.string().trim().min(2).max(100).optional(),
  role: z.enum(ALLOWED_USER_ROLES).optional(),
  isActive: z.boolean().optional(),
});

const ResetPasswordSchema = z.object({
  password: z.string().min(6, 'Mật khẩu mới tối thiểu 6 ký tự.').max(128),
});

function parseImageDataUrl(dataUrl, maxBytes = MAX_IMAGE_BYTES) {
  if (!dataUrl) return null;
  const match = String(dataUrl).match(
    /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/
  );
  if (!match) {
    const err = new Error('Định dạng ảnh không hợp lệ. Chỉ hỗ trợ ảnh PNG, JPG, WebP hoặc GIF.');
    err.status = 400;
    throw err;
  }
  const mimeType = match[1] === 'image/jpg' ? 'image/jpeg' : match[1];
  const base64Data = match[2];
  const buffer = Buffer.from(base64Data, 'base64');
  if (buffer.length > maxBytes) {
    const limitMb = Math.round(maxBytes / (1024 * 1024));
    const err = new Error(`Kích thước ảnh vượt quá giới hạn ${limitMb}MB.`);
    err.status = 400;
    throw err;
  }
  return {
    mimeType,
    base64Data,
    buffer,
    normalizedDataUrl: `data:${mimeType};base64,${base64Data}`,
  };
}

function classifyGeminiError(error) {
  const status = Number(error?.status || error?.statusCode || 0);
  const msg = String(error?.message || '');
  const lower = msg.toLowerCase();

  if (error?.code === 'MISSING_API_KEY') {
    return {
      status: 503,
      code: 'MISSING_API_KEY',
      message:
        'Dịch vụ AI trên máy chủ chưa được cấu hình GEMINI_API_KEYS trong tệp .env. Vui lòng liên hệ quản trị viên.',
    };
  }

  if (
    status === 401 ||
    status === 403 ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('permission_denied') ||
    lower.includes('unauthenticated')
  ) {
    return {
      status: 401,
      code: 'INVALID_API_KEY',
      message:
        'API Key Google AI Studio không hợp lệ hoặc đã hết hiệu lực. Vui lòng kiểm tra GEMINI_API_KEYS.',
    };
  }

  if (status === 429 || lower.includes('resource_exhausted') || lower.includes('quota')) {
    return {
      status: 429,
      code: 'RATE_LIMITED',
      message:
        'Tất cả API Key trong pool đều đang chạm giới hạn lượt gọi (Rate Limit/Quota). Vui lòng thử lại sau giây lát.',
    };
  }

  if (
    status === 503 ||
    status === 504 ||
    lower.includes('high demand') ||
    lower.includes('timeout') ||
    lower.includes('deadline expired')
  ) {
    return {
      status: 503,
      code: 'AI_BUSY',
      message: 'Máy chủ Google Gemini AI đang quá tải tạm thời. Vui lòng thử lại sau vài giây.',
    };
  }

  return {
    status: status >= 400 && status < 600 ? status : 502,
    code: 'GEMINI_API_ERROR',
    message: 'Không thể kết nối tới Google AI Studio lúc này. Hệ thống đã kích hoạt lớp dự phòng an toàn.',
  };
}

function createApp(options = {}) {
  const db = options.db;
  if (!db) {
    throw new Error('createApp yêu cầu tham số db đã kết nối.');
  }

  const geminiModel = resolveDefaultModel(options.geminiModel);
  const jwtSecret = resolveJwtSecret(options.jwtSecret);
  const explicitKeysProvided =
    options.geminiApiKeys !== undefined || options.geminiApiKey !== undefined;
  const rawKeys = explicitKeysProvided
    ? options.geminiApiKeys ?? options.geminiApiKey ?? ''
    : process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || '';

  const apiKeyPool =
    options.apiKeyPool ||
    createApiKeyPool(rawKeys, {
      fallbackSingleKey: explicitKeysProvided ? '' : process.env.GEMINI_API_KEY || '',
    });

  const ocrService =
    options.ocrService ||
    createOcrService({
      enabled: options.ocrEnabled,
    });

  const hasCustomAiRunner = Boolean(options.aiRunner);
  const aiRunner =
    options.aiRunner ||
    createGeminiAiRunner({
      apiKeyPool,
      model: geminiModel,
    });

  const loginLimiter = createLoginRateLimiter(options.loginRateLimit);
  const { requireAuth, requireRole } = createAuthMiddleware(db, jwtSecret);

  // Bộ nhớ đệm LRU ngắn hạn cho kết quả AI text-only
  const analyzeCache = new Map();

  function computeAnalyzeCacheKey(text, ocrText, imageHash) {
    const normText = normalizeText(text);
    const normOcr = normalizeText(ocrText);
    const hash = crypto.createHash('sha256');
    hash.update(String(geminiModel || ''));
    hash.update('\0');
    hash.update(normText);
    hash.update('\0');
    hash.update(normOcr);
    if (!normText && !normOcr) {
      hash.update('\0');
      hash.update(String(imageHash || ''));
    }
    return hash.digest('hex');
  }

  function getCachedAnalysis(cacheKey) {
    const entry = analyzeCache.get(cacheKey);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      analyzeCache.delete(cacheKey);
      return null;
    }
    analyzeCache.delete(cacheKey);
    analyzeCache.set(cacheKey, entry);
    return entry;
  }

  function setCachedAnalysis(cacheKey, analysis, modelUsed) {
    if (analyzeCache.size >= ANALYSIS_CACHE_MAX_ENTRIES) {
      const oldestKey = analyzeCache.keys().next().value;
      analyzeCache.delete(oldestKey);
    }
    analyzeCache.set(cacheKey, {
      analysis,
      modelUsed,
      expiresAt: Date.now() + ANALYSIS_CACHE_TTL_MS,
    });
  }

  // Real-time Alert SSE Hub cho Admin / Counselor Dashboard (Báo động đỏ Mức 3)
  const alertSubscribers = new Set();

  function broadcastCounselorEvent(eventName, payload) {
    if (alertSubscribers.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const sub of alertSubscribers) {
      if (sub.res.writableEnded || sub.res.destroyed) {
        alertSubscribers.delete(sub);
        continue;
      }
      sub.res.write(frame);
      if (typeof sub.res.flush === 'function') {
        sub.res.flush();
      }
    }
  }

  function revokeCounselorAlerts(userId) {
    const targetId = String(userId || '');
    if (!targetId) return;
    for (const sub of alertSubscribers) {
      if (String(sub.user?.id || '') === targetId) {
        try {
          if (!sub.res.writableEnded && !sub.res.destroyed) {
            sub.res.write(`event: account_revoked\ndata: {"reason":"REVOKED"}\n\n`);
            sub.res.end();
          }
        } catch {
          // Ignore close error
        }
        alertSubscribers.delete(sub);
      }
    }
  }

  function initSseResponse(res) {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }
  }

  function attachSseAbort(res) {
    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished && !res.writableEnded) {
        abortController.abort();
      }
    });
    return abortController;
  }

  function sendSseEvent(res, eventName, payload) {
    if (res.writableEnded || res.destroyed) return;
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    if (typeof res.flush === 'function') {
      res.flush();
    }
  }

  function buildAnalysisFromReport(matchedReport) {
    return {
      risk_level: Number(matchedReport.riskLevel),
      category: matchedReport.category,
      confidence_score: Number(matchedReport.confidenceScore || 85),
      evidence_excerpt: matchedReport.evidenceExcerpt || '',
      detected_signals: matchedReport.detectedSignals || '',
      legal_psych_impact: matchedReport.legalPsychImpact || '',
      psychological_first_aid: matchedReport.psychologicalFirstAid || '',
      actionable_steps: Array.isArray(matchedReport.actionableSteps)
        ? matchedReport.actionableSteps
        : [],
    };
  }

  /**
   * Pipeline xử lý chuẩn:
   * 1) Hash ảnh (SHA-256 + dHash) -> Kiểm tra trùng lặp ảnh
   * 2) Local OCR (Tesseract vie+eng + Sharp) nếu chưa có OCR trùng lặp
   * 3) Chuẩn hóa văn bản -> Kiểm tra trùng lặp nội dung (SHA-256 + Jaccard/Cosine)
   * 4) Chỉ gửi TEXT (mô tả + ocrText) lên Cloud AI (xoay vòng API key) -> 3 mức rủi ro (1, 2, 3)
   */
  async function runAnalysisPipeline({
    text = '',
    studentNote = '',
    parsedImage = null,
    allowFallback = true,
    onStage = null,
    onPartial = null,
    signal = null,
  }) {
    const cleanText = String(text || '').trim();
    const cleanNote = String(studentNote || '').trim();
    const aiInputText = [cleanText, cleanNote].filter(Boolean).join('\n').trim();
    let imageHash = null;
    let imagePerceptualHash = null;
    let ocrText = '';
    let ocrMeta = { confidence: 0, durationMs: 0, darkModeInverted: false, fromCache: false };
    let isDuplicate = false;
    let duplicateOfTokenId = null;
    let duplicateReason = null;
    let similarityScore = 0;

    const recentReports = await db.findRecentForDeduplication(200);

    let dupImg = null;
    const incomingCleanTextNorm = normalizeText(cleanText);
    const incomingNoteNorm = normalizeText(cleanNote);

    if (parsedImage) {
      imageHash = computeSha256(parsedImage.buffer);
      try {
        imagePerceptualHash = await computeImageDHash(parsedImage.buffer);
      } catch {
        imagePerceptualHash = null;
      }

      dupImg = findDuplicateImage({
        imageHash,
        imagePerceptualHash,
        recentReports,
      });

      // Chỉ bỏ qua Local OCR khi trùng khớp tuyệt đối SHA-256 (IMAGE_EXACT).
      // Với IMAGE_SIMILAR (dHash), vẫn chạy Local OCR (0 Token Cloud) để tránh nhầm ảnh chat khác chữ cùng giao diện.
      const exactImageReports = imageHash
        ? recentReports.filter((r) => r.imageHash && r.imageHash === imageHash)
        : [];

      if (exactImageReports.length > 0) {
        const reusableOcrReport = exactImageReports.find(
          (r) => Boolean(r.ocrText) || !ocrService?.enabled
        );
        if (reusableOcrReport) {
          ocrText = reusableOcrReport.ocrText || '';
          ocrMeta.fromCache = true;
          const exactFullMatch = exactImageReports.find(
            (r) =>
              (Boolean(r.ocrText) || !ocrService?.enabled) &&
              normalizeText(r.textContent || '') === incomingCleanTextNorm &&
              normalizeText(r.studentNote || '') === incomingNoteNorm
          );
          if (exactFullMatch) {
            isDuplicate = true;
            duplicateOfTokenId = exactFullMatch.tokenId;
            duplicateReason = 'IMAGE_EXACT';
            similarityScore = 1;

            if (typeof onStage === 'function') {
              onStage(
                'dedup_hit',
                'Phát hiện ảnh trùng lặp — tái sử dụng kết quả phân tích tiết kiệm Token AI...',
                95
              );
            }

            const coreText = [cleanText, cleanNote, ocrText].filter(Boolean).join('\n').trim();
            return {
              analysis: buildAnalysisFromReport(exactFullMatch),
              ocrText,
              ocrMeta,
              imageHash,
              imagePerceptualHash,
              contentHash: computeContentHash(coreText),
              contentTokens: tokenizeText(coreText),
              isDuplicate,
              duplicateOfTokenId,
              duplicateReason,
              similarityScore,
              cached: true,
              usedFallback: false,
              modelUsed: 'dedup-cache',
            };
          }
        }
      }

      if (!ocrMeta.fromCache && ocrService) {
        if (typeof onStage === 'function') {
          onStage('ocr', 'Local OCR đang trích xuất văn bản tiếng Việt & Anh từ ảnh...', 38);
        }
        try {
          const ocrRes = await ocrService.extractText(parsedImage.buffer);
          ocrText = ocrRes.text || '';
          ocrMeta = {
            confidence: ocrRes.confidence || 0,
            durationMs: ocrRes.durationMs || 0,
            darkModeInverted: Boolean(ocrRes.darkModeInverted),
            fromCache: false,
          };
        } catch {
          ocrText = '';
        }
      }
    }

    const combinedText = [cleanText, cleanNote, ocrText].filter(Boolean).join('\n').trim();
    const contentHash = computeContentHash(combinedText);
    const contentTokens = tokenizeText(combinedText);

    const dupText = findDuplicateContent({
      combinedText,
      contentHash,
      contentTokens,
      studentNote: cleanNote,
      recentReports,
    });

    const matchedNoteNorm = dupText ? normalizeText(dupText.matchedReport.studentNote || '') : '';
    const hasDifferentNote = incomingNoteNorm !== matchedNoteNorm;

    if (dupText && !hasDifferentNote) {
      isDuplicate = true;
      duplicateOfTokenId = dupText.matchedReport.tokenId;
      duplicateReason = dupText.reason;
      similarityScore = dupText.similarity;

      if (typeof onStage === 'function') {
        onStage('dedup_hit', 'Phát hiện nội dung trùng lặp — tái sử dụng kết quả phân tích cũ...', 95);
      }

      return {
        analysis: buildAnalysisFromReport(dupText.matchedReport),
        ocrText,
        ocrMeta,
        imageHash,
        imagePerceptualHash,
        contentHash,
        contentTokens,
        isDuplicate,
        duplicateOfTokenId,
        duplicateReason,
        similarityScore,
        cached: true,
        usedFallback: false,
        modelUsed: 'dedup-cache',
      };
    }

    let simMatchedReport = null;
    let simMatchedReason = null;
    let simMatchedSimilarity = 0;

    if (parsedImage && !normalizeText(ocrText)) {
      const exactEmptyOcrMatch = imageHash
        ? recentReports.find(
            (r) =>
              r.imageHash &&
              r.imageHash === imageHash &&
              !normalizeText(r.ocrText || '') &&
              normalizeText(r.textContent || '') === incomingCleanTextNorm &&
              normalizeText(r.studentNote || '') === incomingNoteNorm
          )
        : null;

      if (exactEmptyOcrMatch) {
        simMatchedReport = exactEmptyOcrMatch;
        simMatchedReason = 'IMAGE_EXACT';
        simMatchedSimilarity = 1;
      } else if (imagePerceptualHash) {
        let bestDist = Infinity;
        for (const r of recentReports) {
          if (!r.imagePerceptualHash) continue;
          if (
            normalizeText(r.ocrText || '') ||
            normalizeText(r.textContent || '') !== incomingCleanTextNorm ||
            normalizeText(r.studentNote || '') !== incomingNoteNorm
          ) {
            continue;
          }
          const dist = hammingDistanceHex(imagePerceptualHash, r.imagePerceptualHash);
          if (dist <= 3 && dist < bestDist) {
            bestDist = dist;
            simMatchedReport = r;
          }
        }
        if (simMatchedReport) {
          simMatchedReason = 'IMAGE_SIMILAR';
          simMatchedSimilarity = Number(((64 - bestDist) / 64).toFixed(3));
        }
      }
    }

    if (simMatchedReport) {
      if (typeof onStage === 'function') {
        onStage(
          'dedup_hit',
          'Phát hiện ảnh tương đồng cao — tái sử dụng kết quả phân tích tiết kiệm Token AI...',
          95
        );
      }
      return {
        analysis: buildAnalysisFromReport(simMatchedReport),
        ocrText,
        ocrMeta,
        imageHash,
        imagePerceptualHash,
        contentHash,
        contentTokens,
        isDuplicate: true,
        duplicateOfTokenId: simMatchedReport.tokenId,
        duplicateReason: simMatchedReason,
        similarityScore: simMatchedSimilarity,
        cached: true,
        usedFallback: false,
        modelUsed: 'dedup-cache',
      };
    }

    const cacheKey = computeAnalyzeCacheKey(aiInputText, ocrText, imageHash);
    const lruHit = getCachedAnalysis(cacheKey);
    if (lruHit) {
      if (typeof onStage === 'function') {
        onStage('cache_hit', 'Tìm thấy kết quả tức thì từ bộ nhớ đệm SHA-256...', 96);
      }
      return {
        analysis: lruHit.analysis,
        ocrText,
        ocrMeta,
        imageHash,
        imagePerceptualHash,
        contentHash,
        contentTokens,
        isDuplicate: false,
        duplicateOfTokenId: null,
        duplicateReason: null,
        similarityScore: 0,
        cached: true,
        usedFallback: false,
        modelUsed: lruHit.modelUsed,
      };
    }

    // Kiểm tra xem có API key hay runner test không
    if (!apiKeyPool.hasKeys() && !hasCustomAiRunner) {
      if (!allowFallback) {
        const err = new Error('Chưa cấu hình GEMINI_API_KEYS trên máy chủ.');
        err.code = 'MISSING_API_KEY';
        err.status = 503;
        throw err;
      }
      const fallbackAnalysis = buildFallbackAnalysis({ text: aiInputText, ocrText });
      return {
        analysis: fallbackAnalysis,
        ocrText,
        ocrMeta,
        imageHash,
        imagePerceptualHash,
        contentHash,
        contentTokens,
        isDuplicate: false,
        duplicateOfTokenId: null,
        duplicateReason: null,
        similarityScore: 0,
        cached: false,
        usedFallback: true,
        modelUsed: 'local-firstaid-fallback',
      };
    }

    if (typeof onStage === 'function') {
      onStage(
        'scanning',
        ocrText
          ? 'Cloud AI đang phân tích văn bản & nội dung OCR (tiết kiệm 100% Token Vision)...'
          : 'Cloud AI đang phân tích ngữ cảnh, tiếng lóng & 3 mức độ rủi ro...',
        62
      );
    }

    try {
      let analysis;
      if (typeof aiRunner.analyzeStream === 'function' && typeof onPartial === 'function') {
        analysis = await aiRunner.analyzeStream({
          text: aiInputText,
          ocrText,
          signal,
          onPartial,
        });
      } else {
        analysis = await aiRunner.analyze({
          text: aiInputText,
          ocrText,
        });
      }

      const modelUsed = analysis?.__modelUsed || geminiModel;
      setCachedAnalysis(cacheKey, analysis, modelUsed);

      return {
        analysis,
        ocrText,
        ocrMeta,
        imageHash,
        imagePerceptualHash,
        contentHash,
        contentTokens,
        isDuplicate: false,
        duplicateOfTokenId: null,
        duplicateReason: null,
        similarityScore: 0,
        cached: false,
        usedFallback: false,
        modelUsed,
      };
    } catch (error) {
      if (!allowFallback) {
        throw error;
      }
      const fallbackAnalysis = buildFallbackAnalysis({ text: aiInputText, ocrText });
      return {
        analysis: fallbackAnalysis,
        ocrText,
        ocrMeta,
        imageHash,
        imagePerceptualHash,
        contentHash,
        contentTokens,
        isDuplicate: false,
        duplicateOfTokenId: null,
        duplicateReason: null,
        similarityScore: 0,
        cached: false,
        usedFallback: true,
        modelUsed: 'local-firstaid-fallback',
      };
    }
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(
    compression({
      threshold: 512,
      filter: (req, res) => {
        if (req.path.endsWith('/stream') || req.headers.accept === 'text/event-stream') {
          return false;
        }
        return compression.filter(req, res);
      },
    })
  );
  app.use(cookieParser());
  app.use(express.json({ limit: '12mb' }));

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  app.get('/vendor/chart.umd.min.js', (_req, res) => {
    res.sendFile(path.join(__dirname, 'node_modules', 'chart.js', 'dist', 'chart.umd.min.js'));
  });
  app.get('/vendor/lucide.min.js', (_req, res) => {
    res.sendFile(path.join(__dirname, 'node_modules', 'lucide', 'dist', 'umd', 'lucide.min.js'));
  });

  app.use(
    express.static(path.join(__dirname, 'public'), {
      setHeaders: (res) => {
        res.setHeader('Cache-Control', 'no-cache');
      },
    })
  );

  // ==================== HEALTH & CONFIG ====================
  app.get('/api/health', async (_req, res) => {
    const dbOk = await db.ping();
    res.json({
      ok: dbOk,
      db: dbOk ? 'connected' : 'error',
      dbMode: db.mode || 'mongodb',
      model: geminiModel,
      ocrEnabled: Boolean(ocrService?.enabled),
      apiKeyPool: apiKeyPool.getPoolStatus(),
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/config/status', (_req, res) => {
    const poolStatus = apiKeyPool.getPoolStatus();
    res.json({
      ok: true,
      serverKeyConfigured: poolStatus.totalKeys > 0,
      apiKeyPool: poolStatus,
      model: geminiModel,
      schoolName: SCHOOL_NAME,
      riskLevels: ALLOWED_RISK_LEVELS,
      ocrEnabled: Boolean(ocrService?.enabled),
    });
  });

  // ==================== PHÂN HỆ A: STUDENT PORTAL (100% ẨN DANH) ====================
  function validateAnalyzeBody(body) {
    const parsed = AnalyzeRequestSchema.safeParse(body);
    if (!parsed.success) {
      return { status: 400, code: 'VALIDATION_ERROR', error: 'Dữ liệu gửi lên không hợp lệ.' };
    }
    const text = (parsed.data.text || '').trim();
    const rawImage = parsed.data.imageDataUrl || null;
    if (!text && !rawImage) {
      return {
        status: 400,
        code: 'EMPTY_INPUT',
        error: 'Vui lòng nhập nội dung sự việc hoặc tải ảnh chụp màn hình bằng chứng.',
      };
    }
    let parsedImage = null;
    if (rawImage) {
      try {
        parsedImage = parseImageDataUrl(rawImage, MAX_IMAGE_BYTES);
      } catch (err) {
        return {
          status: err.status || 400,
          code: 'INVALID_IMAGE',
          error: err.message,
        };
      }
    }
    return { ok: true, text, parsedImage };
  }

  app.post('/api/analyze', async (req, res) => {
    const startedAt = Date.now();
    const checked = validateAnalyzeBody(req.body);
    if (!checked.ok) {
      return res.status(checked.status).json({ ok: false, code: checked.code, error: checked.error });
    }

    try {
      const result = await runAnalysisPipeline({
        text: checked.text,
        parsedImage: checked.parsedImage,
        allowFallback: false,
      });

      return res.json({
        ok: true,
        cached: result.cached,
        usedFallback: result.usedFallback,
        latencyMs: Date.now() - startedAt,
        modelUsed: result.modelUsed,
        ocrText: result.ocrText,
        ocrMeta: result.ocrMeta,
        deduplication: {
          isDuplicate: result.isDuplicate,
          duplicateOfTokenId: result.duplicateOfTokenId,
          reason: result.duplicateReason,
          similarity: result.similarityScore,
        },
        analysis: result.analysis,
      });
    } catch (error) {
      const mapped = classifyGeminiError(error);
      return res.status(mapped.status).json({ ok: false, code: mapped.code, error: mapped.message });
    }
  });

  app.post('/api/analyze/stream', async (req, res) => {
    const startedAt = Date.now();
    const checked = validateAnalyzeBody(req.body);
    if (!checked.ok) {
      return res.status(checked.status).json({ ok: false, code: checked.code, error: checked.error });
    }

    if (!apiKeyPool.hasKeys() && !hasCustomAiRunner) {
      const mapped = classifyGeminiError({ code: 'MISSING_API_KEY' });
      return res.status(mapped.status).json({ ok: false, code: mapped.code, error: mapped.message });
    }

    initSseResponse(res);
    const abortController = attachSseAbort(res);
    const elapsed = () => Date.now() - startedAt;

    sendSseEvent(res, 'stage', {
      step: 'optimize',
      label: 'Đang kiểm tra mã băm chống trùng lặp & chuẩn bị phân tích...',
      percent: 18,
      elapsedMs: elapsed(),
    });

    try {
      let sentFirstAidStage = false;
      const result = await runAnalysisPipeline({
        text: checked.text,
        parsedImage: checked.parsedImage,
        allowFallback: false,
        signal: abortController.signal,
        onStage: (step, label, percent) => {
          sendSseEvent(res, 'stage', { step, label, percent, elapsedMs: elapsed() });
        },
        onPartial: (fields) => {
          if (!sentFirstAidStage && fields.psychological_first_aid) {
            sentFirstAidStage = true;
            sendSseEvent(res, 'stage', {
              step: 'first_aid',
              label: 'Đang hoàn tất sơ cứu tâm lý & hướng dẫn bảo vệ...',
              percent: 88,
              elapsedMs: elapsed(),
            });
          }
          sendSseEvent(res, 'partial', { fields, elapsedMs: elapsed() });
        },
      });

      if (abortController.signal.aborted) return res.end();

      sendSseEvent(res, 'stage', {
        step: 'done',
        label: 'Hoàn tất phân tích 3 mức rủi ro & sơ cứu tâm lý',
        percent: 100,
        elapsedMs: elapsed(),
      });
      sendSseEvent(res, 'done', {
        ok: true,
        cached: result.cached,
        usedFallback: result.usedFallback,
        latencyMs: elapsed(),
        modelUsed: result.modelUsed,
        ocrText: result.ocrText,
        ocrMeta: result.ocrMeta,
        deduplication: {
          isDuplicate: result.isDuplicate,
          duplicateOfTokenId: result.duplicateOfTokenId,
          reason: result.duplicateReason,
          similarity: result.similarityScore,
        },
        analysis: result.analysis,
      });
      return res.end();
    } catch (error) {
      if (abortController.signal.aborted) return res.end();
      const mapped = classifyGeminiError(error);
      sendSseEvent(res, 'error', {
        ok: false,
        status: mapped.status,
        code: mapped.code,
        error: mapped.message,
      });
      return res.end();
    }
  });

  /**
   * Luồng 1 bước trọn vẹn cho Học sinh:
   * Nhập nội dung / ảnh -> OCR + Lọc trùng + Cloud AI (có fallback 24/7) -> Lưu MongoDB + Cấp Token ID + Real-time Alert nếu Mức 3.
   */
  async function persistReportAndBroadcast({
    gradeLevel,
    textContent,
    studentNote,
    evidenceImage,
    pipelineResult,
  }) {
    const report = await db.createReport({
      gradeLevel,
      textContent,
      ocrText: pipelineResult.ocrText || '',
      studentNote,
      evidenceImage,
      imageHash: pipelineResult.imageHash,
      imagePerceptualHash: pipelineResult.imagePerceptualHash,
      contentHash: pipelineResult.contentHash,
      contentTokens: pipelineResult.contentTokens,
      isDuplicate: pipelineResult.isDuplicate,
      duplicateOfTokenId: pipelineResult.duplicateOfTokenId,
      duplicateReason: pipelineResult.duplicateReason,
      riskLevel: pipelineResult.analysis.risk_level,
      category: pipelineResult.analysis.category,
      confidenceScore: pipelineResult.analysis.confidence_score,
      evidenceExcerpt: pipelineResult.analysis.evidence_excerpt,
      detectedSignals: pipelineResult.analysis.detected_signals,
      legalPsychImpact: pipelineResult.analysis.legal_psych_impact,
      psychologicalFirstAid: pipelineResult.analysis.psychological_first_aid,
      actionableSteps: pipelineResult.analysis.actionable_steps,
    });

    if (report.riskLevel === 3) {
      broadcastCounselorEvent('urgent_report', {
        tokenId: report.tokenId,
        riskLevel: report.riskLevel,
        category: report.category,
        excerpt: report.evidenceExcerpt,
        createdAt: report.createdAt,
      });
    } else {
      broadcastCounselorEvent('new_report', {
        tokenId: report.tokenId,
        riskLevel: report.riskLevel,
        category: report.category,
        createdAt: report.createdAt,
      });
    }

    return report;
  }

  app.post('/api/reports', async (req, res, next) => {
    const startedAt = Date.now();
    const parsed = SubmitReportSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: 'Thông tin báo cáo không hợp lệ.',
      });
    }

    const { grade_level, text, student_note, imageDataUrl } = parsed.data;
    const cleanText = text.trim();
    const cleanNote = student_note.trim();

    let parsedImage = null;
    if (imageDataUrl) {
      try {
        parsedImage = parseImageDataUrl(imageDataUrl, MAX_STORED_IMAGE_BYTES);
      } catch (err) {
        return res.status(err.status || 400).json({
          ok: false,
          code: 'INVALID_IMAGE',
          error: err.message,
        });
      }
    }

    if (!cleanText && !cleanNote && !parsedImage) {
      return res.status(400).json({
        ok: false,
        code: 'EMPTY_REPORT',
        error: 'Vui lòng nhập mô tả sự việc hoặc đính kèm ảnh chụp màn hình.',
      });
    }

    try {
      const pipelineResult = await runAnalysisPipeline({
        text: cleanText,
        studentNote: cleanNote,
        parsedImage,
        allowFallback: true,
      });

      const report = await persistReportAndBroadcast({
        gradeLevel: grade_level,
        textContent: cleanText,
        studentNote: cleanNote,
        evidenceImage: parsedImage ? parsedImage.normalizedDataUrl : null,
        pipelineResult,
      });

      return res.status(201).json({
        ok: true,
        latencyMs: Date.now() - startedAt,
        cached: pipelineResult.cached,
        usedFallback: pipelineResult.usedFallback,
        modelUsed: pipelineResult.modelUsed,
        ocrText: pipelineResult.ocrText,
        ocrMeta: pipelineResult.ocrMeta,
        deduplication: {
          isDuplicate: pipelineResult.isDuplicate,
          duplicateOfTokenId: pipelineResult.duplicateOfTokenId,
          reason: pipelineResult.duplicateReason,
          similarity: pipelineResult.similarityScore,
        },
        analysis: pipelineResult.analysis,
        report: {
          tokenId: report.tokenId,
          gradeLevel: report.gradeLevel,
          riskLevel: report.riskLevel,
          urgentAlert: report.urgentAlert,
          category: report.category,
          status: report.status,
          isDuplicate: report.isDuplicate,
          duplicateOfTokenId: report.duplicateOfTokenId,
          ocrText: report.ocrText,
          createdAt: report.createdAt,
        },
      });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/reports/stream', async (req, res) => {
    const startedAt = Date.now();
    const parsed = SubmitReportSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: 'Thông tin báo cáo không hợp lệ.',
      });
    }

    const { grade_level, text, student_note, imageDataUrl } = parsed.data;
    const cleanText = text.trim();
    const cleanNote = student_note.trim();

    let parsedImage = null;
    if (imageDataUrl) {
      try {
        parsedImage = parseImageDataUrl(imageDataUrl, MAX_STORED_IMAGE_BYTES);
      } catch (err) {
        return res.status(err.status || 400).json({
          ok: false,
          code: 'INVALID_IMAGE',
          error: err.message,
        });
      }
    }

    if (!cleanText && !cleanNote && !parsedImage) {
      return res.status(400).json({
        ok: false,
        code: 'EMPTY_REPORT',
        error: 'Vui lòng nhập mô tả sự việc hoặc đính kèm ảnh chụp màn hình.',
      });
    }

    initSseResponse(res);
    const abortController = attachSseAbort(res);
    const elapsed = () => Date.now() - startedAt;

    sendSseEvent(res, 'stage', {
      step: 'optimize',
      label: 'Đang băm ảnh SHA-256 / dHash & kiểm tra chống trùng lặp...',
      percent: 18,
      elapsedMs: elapsed(),
    });

    try {
      let sentFirstAidStage = false;
      const pipelineResult = await runAnalysisPipeline({
        text: cleanText,
        studentNote: cleanNote,
        parsedImage,
        allowFallback: true,
        signal: abortController.signal,
        onStage: (step, label, percent) => {
          sendSseEvent(res, 'stage', { step, label, percent, elapsedMs: elapsed() });
        },
        onPartial: (fields) => {
          if (!sentFirstAidStage && fields.psychological_first_aid) {
            sentFirstAidStage = true;
            sendSseEvent(res, 'stage', {
              step: 'first_aid',
              label: 'Đang hoàn tất sơ cứu tâm lý & cấp mã Token ID bảo mật...',
              percent: 86,
              elapsedMs: elapsed(),
            });
          }
          sendSseEvent(res, 'partial', { fields, elapsedMs: elapsed() });
        },
      });

      if (abortController.signal.aborted) return res.end();

      const report = await persistReportAndBroadcast({
        gradeLevel: grade_level,
        textContent: cleanText,
        studentNote: cleanNote,
        evidenceImage: parsedImage ? parsedImage.normalizedDataUrl : null,
        pipelineResult,
      });

      sendSseEvent(res, 'stage', {
        step: 'done',
        label: 'Hoàn tất phân tích & đã cấp Mã Tra Cứu Ẩn Danh',
        percent: 100,
        elapsedMs: elapsed(),
      });
      sendSseEvent(res, 'done', {
        ok: true,
        latencyMs: elapsed(),
        cached: pipelineResult.cached,
        usedFallback: pipelineResult.usedFallback,
        modelUsed: pipelineResult.modelUsed,
        ocrText: pipelineResult.ocrText,
        ocrMeta: pipelineResult.ocrMeta,
        deduplication: {
          isDuplicate: pipelineResult.isDuplicate,
          duplicateOfTokenId: pipelineResult.duplicateOfTokenId,
          reason: pipelineResult.duplicateReason,
          similarity: pipelineResult.similarityScore,
        },
        analysis: pipelineResult.analysis,
        report: {
          tokenId: report.tokenId,
          gradeLevel: report.gradeLevel,
          riskLevel: report.riskLevel,
          urgentAlert: report.urgentAlert,
          category: report.category,
          status: report.status,
          isDuplicate: report.isDuplicate,
          duplicateOfTokenId: report.duplicateOfTokenId,
          ocrText: report.ocrText,
          createdAt: report.createdAt,
        },
      });
      return res.end();
    } catch (error) {
      if (abortController.signal.aborted) return res.end();
      sendSseEvent(res, 'error', {
        ok: false,
        status: 500,
        code: 'SUBMIT_ERROR',
        error: 'Không thể lưu báo cáo lúc này, vui lòng thử lại.',
      });
      return res.end();
    }
  });

  // Hỗ trợ endpoint /api/tickets (2-step) tương thích gọn gàng
  app.post('/api/tickets', async (req, res, next) => {
    const parsedBody = CreateTicketSchema.safeParse(req.body);
    if (!parsedBody.success) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: 'Thông tin hồ sơ không đầy đủ hoặc không hợp lệ.',
      });
    }

    const { grade_level, reported_text, ocr_text, student_note, evidence_image, analysis } =
      parsedBody.data;

    let parsedImage = null;
    if (evidence_image) {
      try {
        parsedImage = parseImageDataUrl(evidence_image, MAX_STORED_IMAGE_BYTES);
      } catch (err) {
        return res.status(err.status || 400).json({
          ok: false,
          code: 'INVALID_IMAGE',
          error: err.message,
        });
      }
    }

    if (!reported_text.trim() && !parsedImage && !student_note.trim()) {
      return res.status(400).json({
        ok: false,
        code: 'EMPTY_REPORT',
        error: 'Hồ sơ cần có nội dung hoặc ảnh bằng chứng kèm theo.',
      });
    }

    try {
      const imageHash = parsedImage ? computeSha256(parsedImage.buffer) : null;
      let imagePerceptualHash = null;
      if (parsedImage) {
        try {
          imagePerceptualHash = await computeImageDHash(parsedImage.buffer);
        } catch {
          imagePerceptualHash = null;
        }
      }
      const combined = [reported_text.trim(), student_note.trim(), ocr_text.trim()]
        .filter(Boolean)
        .join('\n')
        .trim();
      const contentHash = computeContentHash(combined);
      const contentTokens = tokenizeText(combined);

      const report = await persistReportAndBroadcast({
        gradeLevel: grade_level,
        textContent: reported_text.trim(),
        studentNote: student_note.trim(),
        evidenceImage: parsedImage ? parsedImage.normalizedDataUrl : null,
        pipelineResult: {
          ocrText: ocr_text.trim(),
          imageHash,
          imagePerceptualHash,
          contentHash,
          contentTokens,
          isDuplicate: false,
          duplicateOfTokenId: null,
          duplicateReason: null,
          analysis,
        },
      });

      return res.status(201).json({
        ok: true,
        report,
        ticket: report,
      });
    } catch (err) {
      return next(err);
    }
  });

  async function handleGetReportByToken(req, res, next) {
    const tokenId = String(req.params.tokenId || req.params.code || '').trim().toUpperCase();
    if (!TOKEN_ID_REGEX.test(tokenId)) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_TOKEN_ID',
        error: 'Mã tra cứu không đúng định dạng (ví dụ: SH-8F3K2P9A).',
      });
    }
    try {
      const result = await db.getReportWithMessages(tokenId);
      if (!result) {
        return res.status(404).json({
          ok: false,
          code: 'NOT_FOUND',
          error: 'Không tìm thấy hồ sơ với mã tra cứu này.',
        });
      }
      return res.json({
        ok: true,
        report: result.report,
        ticket: result.report,
        messages: result.messages,
      });
    } catch (err) {
      return next(err);
    }
  }

  app.get('/api/reports/:tokenId', handleGetReportByToken);
  app.get('/api/tickets/:code', handleGetReportByToken);

  async function handleStudentPostMessage(req, res, next) {
    const tokenId = String(req.params.tokenId || req.params.code || '').trim().toUpperCase();
    if (!TOKEN_ID_REGEX.test(tokenId)) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_TOKEN_ID',
        error: 'Mã tra cứu không đúng định dạng.',
      });
    }

    const parsed = MessageInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: parsed.error.issues[0]?.message || 'Nội dung tin nhắn không hợp lệ.',
      });
    }

    try {
      const added = await db.addMessage(tokenId, 'STUDENT', parsed.data.content);
      if (!added) {
        return res.status(404).json({
          ok: false,
          code: 'NOT_FOUND',
          error: 'Không tìm thấy hồ sơ với mã này.',
        });
      }

      let aiMessage = null;
      if (parsed.data.askAi) {
        let aiReply = buildInstantChatFirstAid(parsed.data.content);
        if (apiKeyPool.hasKeys() || hasCustomAiRunner) {
          try {
            const ticketCtx = await db.getReportWithMessages(tokenId);
            const history = [];
            if (ticketCtx?.report) {
              const summaryParts = [
                `Hồ sơ ${ticketCtx.report.tokenId} (Mức ${ticketCtx.report.riskLevel} - ${ticketCtx.report.category})`,
                ticketCtx.report.textContent ? `Nội dung: ${ticketCtx.report.textContent.slice(0, 400)}` : '',
                ticketCtx.report.ocrText ? `OCR từ ảnh: ${ticketCtx.report.ocrText.slice(0, 400)}` : '',
              ].filter(Boolean);
              history.push({ role: 'user', text: summaryParts.join(' | ') });
              const prevMsgs = (ticketCtx.messages || []).slice(0, -1).slice(-6);
              for (const m of prevMsgs) {
                history.push({
                  role: m.senderRole === 'STUDENT' ? 'user' : 'assistant',
                  text: String(m.content || '').slice(0, 600),
                });
              }
            }
            const chatRes = await aiRunner.chat({
              message: parsed.data.content,
              history,
            });
            if (chatRes?.reply) aiReply = chatRes.reply;
          } catch {
            // Giữ nguyên phản hồi sơ cứu tức thì nếu Cloud AI bận
          }
        }
        const addedAi = await db.addMessage(tokenId, 'AI', aiReply);
        aiMessage = addedAi?.message || null;
      }

      broadcastCounselorEvent('student_message', {
        tokenId,
        status: added.status,
        updatedAt: added.updatedAt,
      });

      return res.status(201).json({
        ok: true,
        message: added.message,
        aiMessage,
        status: added.status,
        updatedAt: added.updatedAt,
      });
    } catch (err) {
      return next(err);
    }
  }

  app.post('/api/reports/:tokenId/messages', handleStudentPostMessage);
  app.post('/api/tickets/:code/messages', handleStudentPostMessage);

  // ==================== TRỢ LÝ AI SƠ CỨU TÂM LÝ 24/7 (CHAT) ====================
  app.post('/api/chat', async (req, res) => {
    const startedAt = Date.now();
    const parsed = ChatRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: parsed.error.issues[0]?.message || 'Câu hỏi không hợp lệ.',
      });
    }

    const instantFirstAid = buildInstantChatFirstAid(parsed.data.message);
    if (!apiKeyPool.hasKeys() && !hasCustomAiRunner) {
      return res.json({
        ok: true,
        usedFallback: true,
        latencyMs: Date.now() - startedAt,
        modelUsed: 'local-firstaid-24x7',
        reply: instantFirstAid,
        interactionId: null,
      });
    }

    try {
      const result = await aiRunner.chat({
        message: parsed.data.message,
        previousInteractionId: parsed.data.previousInteractionId || null,
        history: parsed.data.history || [],
      });
      return res.json({
        ok: true,
        usedFallback: false,
        latencyMs: Date.now() - startedAt,
        modelUsed: result.modelUsed || geminiModel,
        reply: result.reply,
        interactionId: result.interactionId,
      });
    } catch {
      return res.json({
        ok: true,
        usedFallback: true,
        latencyMs: Date.now() - startedAt,
        modelUsed: 'local-firstaid-24x7',
        reply: instantFirstAid,
        interactionId: null,
      });
    }
  });

  app.post('/api/chat/stream', async (req, res) => {
    const startedAt = Date.now();
    const parsed = ChatRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: parsed.error.issues[0]?.message || 'Câu hỏi không hợp lệ.',
      });
    }

    initSseResponse(res);
    const abortController = attachSseAbort(res);
    const instantFirstAid = buildInstantChatFirstAid(parsed.data.message);

    // Phát ngay sơ cứu tức thì ở 0ms (0 giây chờ đợi)
    sendSseEvent(res, 'instant', {
      reply: instantFirstAid,
      latencyMs: Date.now() - startedAt,
    });

    if (!apiKeyPool.hasKeys() && !hasCustomAiRunner) {
      sendSseEvent(res, 'delta', { text: instantFirstAid });
      sendSseEvent(res, 'done', {
        ok: true,
        usedFallback: true,
        latencyMs: Date.now() - startedAt,
        modelUsed: 'local-firstaid-24x7',
        reply: instantFirstAid,
        interactionId: null,
      });
      return res.end();
    }

    try {
      let result;
      if (typeof aiRunner.chatStream === 'function') {
        result = await aiRunner.chatStream({
          message: parsed.data.message,
          previousInteractionId: parsed.data.previousInteractionId || null,
          history: parsed.data.history || [],
          signal: abortController.signal,
          onDelta: (deltaText) => {
            sendSseEvent(res, 'delta', { text: deltaText });
          },
        });
      } else {
        result = await aiRunner.chat({
          message: parsed.data.message,
          previousInteractionId: parsed.data.previousInteractionId || null,
          history: parsed.data.history || [],
        });
        sendSseEvent(res, 'delta', { text: result.reply });
      }

      if (abortController.signal.aborted) return res.end();
      sendSseEvent(res, 'done', {
        ok: true,
        usedFallback: false,
        latencyMs: Date.now() - startedAt,
        modelUsed: result.modelUsed || geminiModel,
        reply: result.reply,
        interactionId: result.interactionId,
      });
      return res.end();
    } catch {
      if (abortController.signal.aborted) return res.end();
      sendSseEvent(res, 'delta', { text: instantFirstAid });
      sendSseEvent(res, 'done', {
        ok: true,
        usedFallback: true,
        latencyMs: Date.now() - startedAt,
        modelUsed: 'local-firstaid-24x7',
        reply: instantFirstAid,
        interactionId: null,
      });
      return res.end();
    }
  });

  // ==================== PHÂN HỆ B: AUTHENTICATION & RBAC ====================
  app.post('/api/auth/login', async (req, res, next) => {
    const parsed = LoginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: parsed.error.issues[0]?.message || 'Thông tin đăng nhập không hợp lệ.',
      });
    }

    const username = parsed.data.username.toLowerCase();
    const limitStatus = loginLimiter.checkLimit(req, username);
    if (!limitStatus.allowed) {
      res.setHeader('Retry-After', String(limitStatus.retryAfterSeconds));
      return res.status(429).json({
        ok: false,
        code: 'RATE_LIMITED',
        retryAfterSeconds: limitStatus.retryAfterSeconds,
        error: `Bạn đã đăng nhập sai quá nhiều lần. Vui lòng thử lại sau ${Math.ceil(
          limitStatus.retryAfterSeconds / 60
        )} phút.`,
      });
    }

    try {
      const user = await db.getUserByUsername(username);
      if (!user) {
        loginLimiter.recordFailure(req, username);
        return res.status(401).json({
          ok: false,
          code: 'INVALID_CREDENTIALS',
          error: 'Tên đăng nhập hoặc mật khẩu không chính xác.',
        });
      }

      if (!user.isActive) {
        return res.status(403).json({
          ok: false,
          code: 'ACCOUNT_LOCKED',
          error: 'Tài khoản này đang bị khóa. Vui lòng liên hệ Tổ trưởng Tổ tư vấn.',
        });
      }

      const passwordOk = await verifyPassword(parsed.data.password, user.passwordHash);
      if (!passwordOk) {
        loginLimiter.recordFailure(req, username);
        return res.status(401).json({
          ok: false,
          code: 'INVALID_CREDENTIALS',
          error: 'Tên đăng nhập hoặc mật khẩu không chính xác.',
        });
      }

      loginLimiter.resetLimit(req, username);
      await db.updateUserLastLogin(user.id);
      const refreshed = (await db.getUserById(user.id)) || user;
      const { passwordHash: _ignored, ...safeUser } = refreshed;

      const token = signAuthToken(safeUser, jwtSecret);
      setAuthCookie(res, token, req);

      return res.json({
        ok: true,
        token,
        expiresInSeconds: JWT_EXPIRES_SECONDS,
        user: safeUser,
      });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/auth/logout', (req, res) => {
    clearAuthCookie(res, req);
    res.json({ ok: true });
  });

  app.get('/api/auth/me', requireAuth, (req, res) => {
    res.json({ ok: true, user: req.user });
  });

  // ==================== COUNSELOR & ADMIN DASHBOARD ====================
  app.get('/api/counselor/alerts/stream', requireAuth, async (req, res) => {
    initSseResponse(res);
    const subscriber = { res, user: req.user };
    alertSubscribers.add(subscriber);

    try {
      const analytics = await db.getAnalytics();
      sendSseEvent(res, 'connected', {
        ok: true,
        urgentActiveCount: analytics.urgentActiveCount || 0,
      });
    } catch {
      sendSseEvent(res, 'connected', { ok: true, urgentActiveCount: 0 });
    }

    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        clearInterval(heartbeat);
        alertSubscribers.delete(subscriber);
        return;
      }
      res.write(': keepalive\n\n');
    }, 25000);
    heartbeat.unref?.();

    req.on('close', () => {
      clearInterval(heartbeat);
      alertSubscribers.delete(subscriber);
    });
  });

  app.get('/api/counselor/dashboard', requireAuth, async (req, res, next) => {
    try {
      const statusFilter = String(req.query.status || '').trim().toLowerCase();
      const riskFilter = req.query.riskLevel ? Number(req.query.riskLevel) : null;
      const [reports, analytics] = await Promise.all([
        db.listReportsPrioritized({ status: statusFilter, riskLevel: riskFilter }),
        db.getAnalytics(),
      ]);

      res.json({
        ok: true,
        user: req.user,
        analytics,
        reports,
        tickets: reports,
      });
    } catch (err) {
      next(err);
    }
  });

  async function handleCounselorGetReport(req, res, next) {
    const tokenId = String(req.params.tokenId || req.params.code || '').trim().toUpperCase();
    if (!TOKEN_ID_REGEX.test(tokenId)) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_TOKEN_ID',
        error: 'Mã hồ sơ không hợp lệ.',
      });
    }
    try {
      const result = await db.getReportWithMessages(tokenId);
      if (!result) {
        return res.status(404).json({
          ok: false,
          code: 'NOT_FOUND',
          error: 'Không tìm thấy hồ sơ.',
        });
      }
      return res.json({
        ok: true,
        report: result.report,
        ticket: result.report,
        messages: result.messages,
      });
    } catch (err) {
      return next(err);
    }
  }

  app.get('/api/counselor/reports/:tokenId', requireAuth, handleCounselorGetReport);
  app.get('/api/counselor/tickets/:code', requireAuth, handleCounselorGetReport);

  async function handleCounselorUpdateStatus(req, res, next) {
    const tokenId = String(req.params.tokenId || req.params.code || '').trim().toUpperCase();
    if (!TOKEN_ID_REGEX.test(tokenId)) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_TOKEN_ID',
        error: 'Mã hồ sơ không hợp lệ.',
      });
    }

    const parsed = StatusUpdateSchema.safeParse({
      status: String(req.body?.status || '').trim().toLowerCase(),
    });
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: 'Trạng thái cập nhật không hợp lệ (pending, in_progress, resolved).',
      });
    }

    try {
      const updated = await db.updateReportStatus(tokenId, parsed.data.status, req.user.username);
      if (!updated) {
        return res.status(404).json({
          ok: false,
          code: 'NOT_FOUND',
          error: 'Không tìm thấy hồ sơ.',
        });
      }
      broadcastCounselorEvent('status_changed', {
        tokenId: updated.tokenId,
        status: updated.status,
      });
      return res.json({ ok: true, report: updated, ticket: updated });
    } catch (err) {
      return next(err);
    }
  }

  app.patch('/api/counselor/reports/:tokenId/status', requireAuth, handleCounselorUpdateStatus);
  app.patch('/api/counselor/tickets/:code/status', requireAuth, handleCounselorUpdateStatus);

  async function handleCounselorPostMessage(req, res, next) {
    const tokenId = String(req.params.tokenId || req.params.code || '').trim().toUpperCase();
    if (!TOKEN_ID_REGEX.test(tokenId)) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_TOKEN_ID',
        error: 'Mã hồ sơ không hợp lệ.',
      });
    }

    const parsed = MessageInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: parsed.error.issues[0]?.message || 'Nội dung phản hồi không hợp lệ.',
      });
    }

    try {
      const rolePrefix = req.user.role === 'SUPER_ADMIN' ? 'Tổ trưởng' : 'Tư vấn viên';
      const added = await db.addMessage(tokenId, 'COUNSELOR', parsed.data.content, {
        senderLabel: `${req.user.fullName} (${rolePrefix})`,
        counselorUsername: req.user.username,
      });
      if (!added) {
        return res.status(404).json({
          ok: false,
          code: 'NOT_FOUND',
          error: 'Không tìm thấy hồ sơ.',
        });
      }

      broadcastCounselorEvent('counselor_message', {
        tokenId,
        status: added.status,
        updatedAt: added.updatedAt,
      });

      return res.status(201).json({
        ok: true,
        message: added.message,
        status: added.status,
        assignedCounselor: added.assignedCounselor,
        updatedAt: added.updatedAt,
      });
    } catch (err) {
      return next(err);
    }
  }

  app.post('/api/counselor/reports/:tokenId/messages', requireAuth, handleCounselorPostMessage);
  app.post('/api/counselor/tickets/:code/messages', requireAuth, handleCounselorPostMessage);

  // ==================== SUPER_ADMIN ONLY: QUẢN LÝ TÀI KHOẢN TƯ VẤN VIÊN ====================
  app.get('/api/admin/users', requireAuth, requireRole('SUPER_ADMIN'), async (_req, res, next) => {
    try {
      const users = await db.listUsers();
      res.json({ ok: true, users });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/admin/users', requireAuth, requireRole('SUPER_ADMIN'), async (req, res, next) => {
    const parsed = CreateUserSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: parsed.error.issues[0]?.message || 'Thông tin tài khoản không hợp lệ.',
      });
    }

    try {
      const passwordHash = await hashPassword(parsed.data.password);
      const user = await db.createUser({
        username: parsed.data.username,
        passwordHash,
        fullName: parsed.data.fullName,
        role: parsed.data.role,
        createdBy: req.user.username,
      });
      return res.status(201).json({ ok: true, user });
    } catch (err) {
      if (err.status) {
        return res.status(err.status).json({ ok: false, code: err.code || 'ERROR', error: err.message });
      }
      return next(err);
    }
  });

  app.patch('/api/admin/users/:id', requireAuth, requireRole('SUPER_ADMIN'), async (req, res, next) => {
    const parsed = UpdateUserSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: 'Thông tin cập nhật tài khoản không hợp lệ.',
      });
    }

    if (String(req.params.id) === String(req.user.id) && parsed.data.isActive === false) {
      return res.status(400).json({
        ok: false,
        code: 'SELF_LOCK_FORBIDDEN',
        error: 'Không thể tự khóa tài khoản đang đăng nhập.',
      });
    }

    try {
      const updated = await db.updateUser(req.params.id, parsed.data);
      if (!updated) {
        return res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Không tìm thấy tài khoản.' });
      }
      if (!updated.isActive) {
        revokeCounselorAlerts(updated.id);
      }
      return res.json({ ok: true, user: updated });
    } catch (err) {
      if (err.status) {
        return res.status(err.status).json({ ok: false, code: err.code || 'ERROR', error: err.message });
      }
      return next(err);
    }
  });

  app.patch(
    '/api/admin/users/:id/password',
    requireAuth,
    requireRole('SUPER_ADMIN'),
    async (req, res, next) => {
      const parsed = ResetPasswordSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          error: parsed.error.issues[0]?.message || 'Mật khẩu mới không hợp lệ.',
        });
      }

      try {
        const passwordHash = await hashPassword(parsed.data.password);
        const updated = await db.updateUserPassword(req.params.id, passwordHash);
        if (!updated) {
          return res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Không tìm thấy tài khoản.' });
        }
        return res.json({ ok: true, user: updated });
      } catch (err) {
        return next(err);
      }
    }
  );

  app.delete('/api/admin/users/:id', requireAuth, requireRole('SUPER_ADMIN'), async (req, res, next) => {
    if (String(req.params.id) === String(req.user.id)) {
      return res.status(400).json({
        ok: false,
        code: 'SELF_DELETE_FORBIDDEN',
        error: 'Không thể tự xóa tài khoản đang đăng nhập.',
      });
    }

    try {
      const deleted = await db.deleteUser(req.params.id);
      if (!deleted) {
        return res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Không tìm thấy tài khoản.' });
      }
      revokeCounselorAlerts(deleted.id);
      return res.json({ ok: true, user: deleted });
    } catch (err) {
      if (err.status) {
        return res.status(err.status).json({ ok: false, code: err.code || 'ERROR', error: err.message });
      }
      return next(err);
    }
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({
      ok: false,
      code: 'NOT_FOUND',
      error: 'Endpoint không tồn tại.',
    });
  });

  // Phân tách rõ ràng 2 phân hệ theo route
  app.get(['/admin', '/admin/{*splat}', '/counselor', '/counselor/{*splat}'], (_req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'admin.html'));
  });

  app.get('/{*splat}', (_req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  });

  app.use((err, _req, res, _next) => {
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({
        ok: false,
        code: 'PAYLOAD_TOO_LARGE',
        error: 'Dung lượng ảnh hoặc dữ liệu gửi lên vượt quá giới hạn cho phép.',
      });
    }
    return res.status(err?.status || 500).json({
      ok: false,
      code: err?.code || 'INTERNAL_ERROR',
      error: err?.status ? err.message : 'Đã xảy ra lỗi hệ thống. Vui lòng thử lại.',
    });
  });

  return { app, db, ocrService, apiKeyPool };
}

async function startServer() {
  const PORT = Number(process.env.PORT || 3000);
  const db = await connectMongoDatabase(process.env.MONGODB_URI);

  const seedResult = await db.seedDefaultSuperAdmin({
    username: process.env.DEFAULT_ADMIN_USER,
    password: process.env.DEFAULT_ADMIN_PASS,
    fullName: 'Tổ trưởng Tổ tư vấn',
  });
  if (seedResult.seeded) {
    console.log(`[Auth] Đã tự động khởi tạo tài khoản SUPER_ADMIN mặc định: ${seedResult.user.username}`);
  } else if (seedResult.skippedReason === 'MISSING_DEFAULT_ADMIN_ENV') {
    console.warn(
      '[Auth] Cảnh báo: DB chưa có SUPER_ADMIN và chưa cấu hình DEFAULT_ADMIN_USER / DEFAULT_ADMIN_PASS trong môi trường.'
    );
  }

  const rawKeys = process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || '';
  const keyCount = parseGeminiApiKeys(rawKeys).length;
  const { app, ocrService } = createApp({ db });

  const server = app.listen(PORT, () => {
    console.log(
      `SafeSchool AI đang chạy tại http://localhost:${PORT} | DB: MongoDB | Model: ${resolveDefaultModel()} | API Keys Pool: ${keyCount}`
    );
  });
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  const shutdown = async () => {
    server.closeAllConnections?.();
    server.close(async () => {
      await ocrService.terminate();
      await db.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return { server, app, db, ocrService };
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error('[SafeSchool AI] Khởi động thất bại:', err.message);
    process.exit(1);
  });
}

module.exports = {
  createApp,
  startServer,
  parseImageDataUrl,
  ANALYSIS_RESPONSE_SCHEMA,
};
