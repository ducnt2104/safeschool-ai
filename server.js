'use strict';

require('dotenv').config();

const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const { z } = require('zod');

const { connectMongoDatabase } = require('./database');
const { TOKEN_ID_REGEX, ALLOWED_STATUSES, ALLOWED_RISK_LEVELS, ALLOWED_USER_ROLES } = require('./src/db/models');
const { createApiKeyPool, parseGeminiApiKeys } = require('./src/services/apiKeyPool');
const { createOcrService } = require('./src/services/ocr');
const nativeCore = require('./src/services/nativeCore');
const { createLruTtlCache } = require('./src/services/lruCache');
const {
  sanitizeNoSqlPayload,
  sanitizeXssText,
  createLocalGuardMiddleware,
} = require('./src/services/localGuard');
const {
  STANDARD_REFUSAL_MESSAGE,
  scanPromptInjection,
  guardAiAnalysisOutput,
  guardAiChatOutput,
} = require('./src/services/promptDefense');
const {
  computeSha256,
  computeImageDHash,
  computeImagePHash,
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
  hp_website: z.string().max(500).optional().default(''),
});

const SubmitReportSchema = z.object({
  grade_level: z.enum(['10', '11', '12', 'ANONYMOUS']).optional().default('ANONYMOUS'),
  text: z.string().max(6000).optional().default(''),
  student_note: z.string().max(2000).optional().default(''),
  imageDataUrl: z.string().max(12 * 1024 * 1024).nullable().optional(),
  hp_website: z.string().max(500).optional().default(''),
});

const CreateTicketSchema = z.object({
  grade_level: z.enum(['10', '11', '12', 'ANONYMOUS']).default('ANONYMOUS'),
  reported_text: z.string().max(6000).optional().default(''),
  ocr_text: z.string().max(12000).optional().default(''),
  student_note: z.string().max(2000).optional().default(''),
  evidence_image: z.string().max(6 * 1024 * 1024).nullable().optional(),
  hp_website: z.string().max(500).optional().default(''),
  analysis: AnalysisResultSchema,
});

const MessageInputSchema = z.object({
  content: z
    .string()
    .trim()
    .min(1, 'Vui lòng nhập nội dung tin nhắn.')
    .max(4000, 'Tin nhắn tối đa 4.000 ký tự.'),
  askAi: z.boolean().optional().default(false),
  hp_website: z.string().max(500).optional().default(''),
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
  hp_website: z.string().max(500).optional().default(''),
});

const ObjectIdParamSchema = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{24}$/, 'ID tài khoản không đúng định dạng.');

const DashboardQuerySchema = z.object({
  status: z.enum(ALLOWED_STATUSES).optional(),
  riskLevel: z.coerce.number().int().min(1).max(3).optional(),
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
  const localGuard = createLocalGuardMiddleware(options.localGuardOptions || options.localGuard);

  // Bộ nhớ đệm LRU TTL ngắn hạn cho kết quả AI text-only
  const analyzeCache = createLruTtlCache({
    maxEntries: ANALYSIS_CACHE_MAX_ENTRIES,
    ttlMs: ANALYSIS_CACHE_TTL_MS,
  });

  const EMPTY_FORENSICS = {
    hasImage: false,
    authenticityScore: 100,
    suspectedAiOrEdited: false,
    reasons: [],
    qualityPassed: true,
    elaScore: 0,
    noiseInconsistency: 0,
    engine: null,
  };

  function buildForensicsSummary(inspection) {
    if (!inspection) return { ...EMPTY_FORENSICS };
    return {
      hasImage: true,
      authenticityScore: Number(inspection.authenticityScore ?? 100),
      suspectedAiOrEdited: Boolean(inspection.suspectedAiOrEdited),
      reasons: Array.isArray(inspection.forensicsReasons) ? inspection.forensicsReasons : [],
      qualityPassed: Boolean(inspection.qualityPassed),
      elaScore: Number(inspection.elaScore ?? 0),
      noiseInconsistency: Number(inspection.noiseInconsistency ?? 0),
      engine: inspection.engine || 'unknown',
    };
  }

  async function inspectUploadedImage(buffer, maxBytes) {
    const inspection = await nativeCore.inspectAndHashImage(buffer, { maxBytes });
    if (!inspection || !inspection.valid) {
      return {
        ok: false,
        status: 400,
        code: inspection?.rejectCode || 'INVALID_IMAGE',
        error:
          inspection?.rejectMessage ||
          'File ảnh không hợp lệ hoặc bị đổi đuôi giả mạo. Chỉ chấp nhận ảnh chụp màn hình PNG, JPG hoặc WebP thật.',
      };
    }
    if (inspection.qualityPassed === false) {
      return {
        ok: false,
        status: 400,
        code: inspection.qualityCode || 'IMAGE_LOW_QUALITY',
        error:
          inspection.qualityMessage ||
          'Ảnh bị mờ/lỗi hoặc không đủ độ rõ, vui lòng chụp rõ màn hình hơn để hệ thống hỗ trợ chính xác.',
      };
    }
    return {
      ok: true,
      inspection,
      forensics: buildForensicsSummary(inspection),
    };
  }

  function buildLayer1RefusalAnalysis() {
    return {
      risk_level: 1,
      is_off_topic: true,
      suspected_injection: true,
      summary: STANDARD_REFUSAL_MESSAGE,
      reply: STANDARD_REFUSAL_MESSAGE,
      category: 'Yêu cầu ngoài phạm vi / Nghi ngờ Prompt Injection',
      confidence_score: 100,
      evidence_excerpt: 'Không áp dụng (yêu cầu ngoài phạm vi hỗ trợ hoặc nghi ngờ can thiệp hệ thống).',
      detected_signals: 'Hệ thống tường lửa ngữ nghĩa phát hiện nội dung nằm ngoài phạm vi hỗ trợ học đường.',
      legal_psych_impact: 'SafeSchool AI chỉ hỗ trợ phân tích bắt nạt trực tuyến và sơ cứu tâm lý học đường.',
      psychological_first_aid: STANDARD_REFUSAL_MESSAGE,
      actionable_steps: [
        'Nếu bạn đang gặp tình huống bị bắt nạt, đe dọa hoặc áp lực tâm lý trên mạng, hãy mô tả sự việc cụ thể để được hỗ trợ.',
        'Đính kèm ảnh chụp màn hình rõ nét nếu cần phân tích bằng chứng.',
        'Liên hệ Tổ Tư vấn Nhà trường qua Mã Tra Cứu hoặc Tổng đài 111 khi cần hỗ trợ khẩn cấp.',
      ],
    };
  }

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
    return analyzeCache.get(cacheKey);
  }

  function setCachedAnalysis(cacheKey, analysis, modelUsed) {
    analyzeCache.set(cacheKey, {
      analysis,
      modelUsed,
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
    return guardAiAnalysisOutput({
      risk_level: Number(matchedReport.riskLevel),
      is_off_topic: false,
      suspected_injection: false,
      summary: '',
      reply: '',
      category: matchedReport.category,
      confidence_score: Number(matchedReport.confidenceScore || 85),
      evidence_excerpt: matchedReport.evidenceExcerpt || '',
      detected_signals: matchedReport.detectedSignals || '',
      legal_psych_impact: matchedReport.legalPsychImpact || '',
      psychological_first_aid: matchedReport.psychologicalFirstAid || '',
      actionable_steps: Array.isArray(matchedReport.actionableSteps)
        ? matchedReport.actionableSteps
        : [],
    });
  }

  /**
   * Pipeline xử lý chuẩn:
   * 1) Hash ảnh (SHA-256 + dHash + pHash) & Forensics từ Rust nativeCore -> Kiểm tra trùng lặp ảnh
   * 2) Local OCR (Tesseract vie+eng + Rust/Sharp preprocessing) nếu chưa có OCR trùng lặp
   * 3) Tường lửa Layer 1 quét Indirect Prompt Injection trên cả văn bản và ocrText
   * 4) Chuẩn hóa văn bản -> Kiểm tra trùng lặp nội dung (SHA-256 + Jaccard/Cosine/SimHash)
   * 5) Chỉ gửi TEXT bọc XML cách ly lên Cloud AI (xoay vòng API key) + Layer 3 Guard -> 3 mức rủi ro (1, 2, 3)
   */
  async function runAnalysisPipeline({
    text = '',
    studentNote = '',
    parsedImage = null,
    imageInspection = null,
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
    let imagePhash = null;
    const forensics = parsedImage
      ? buildForensicsSummary(imageInspection)
      : { ...EMPTY_FORENSICS };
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
      imageHash = imageInspection?.sha256 || computeSha256(parsedImage.buffer);
      if (imageInspection?.dhash) {
        imagePerceptualHash = imageInspection.dhash;
      } else {
        try {
          imagePerceptualHash = await computeImageDHash(parsedImage.buffer);
        } catch {
          imagePerceptualHash = null;
        }
      }
      if (imageInspection?.phash) {
        imagePhash = imageInspection.phash;
      } else {
        try {
          imagePhash = await computeImagePHash(parsedImage.buffer);
        } catch {
          imagePhash = null;
        }
      }

      dupImg = findDuplicateImage({
        imageHash,
        imagePerceptualHash,
        imagePhash,
        recentReports,
      });

      // Chỉ bỏ qua Local OCR khi trùng khớp tuyệt đối SHA-256 (IMAGE_EXACT).
      // Với IMAGE_SIMILAR (dHash/pHash), vẫn chạy Local OCR (0 Token Cloud) để tránh nhầm ảnh chat khác chữ cùng giao diện.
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
              imagePhash,
              forensics,
              contentHash: computeContentHash(coreText),
              contentTokens: tokenizeText(coreText),
              isDuplicate,
              duplicateOfTokenId,
              duplicateReason,
              similarityScore,
              cached: true,
              usedFallback: false,
              blockedByFirewall: false,
              isOffTopic: false,
              suspectedInjection: false,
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
          ocrText = sanitizeXssText(ocrRes.text || '').trim();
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

    // Layer 1 Firewall sau OCR: chặn Indirect Prompt Injection ẩn trong ảnh chụp màn hình (0 Cloud AI calls)
    const postOcrScan = scanPromptInjection({
      text: cleanText,
      studentNote: cleanNote,
      ocrText,
    });
    if (postOcrScan.blocked) {
      return {
        analysis: buildLayer1RefusalAnalysis(),
        ocrText: '',
        ocrMeta: { ...ocrMeta, redactedByFirewall: true },
        imageHash,
        imagePerceptualHash,
        imagePhash,
        forensics,
        contentHash: '',
        contentTokens: [],
        isDuplicate: false,
        duplicateOfTokenId: null,
        duplicateReason: null,
        similarityScore: 0,
        cached: false,
        usedFallback: false,
        blockedByFirewall: true,
        isOffTopic: true,
        suspectedInjection: true,
        modelUsed: 'prompt-defense-layer1',
      };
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
        imagePhash,
        forensics,
        contentHash,
        contentTokens,
        isDuplicate,
        duplicateOfTokenId,
        duplicateReason,
        similarityScore,
        cached: true,
        usedFallback: false,
        blockedByFirewall: false,
        isOffTopic: false,
        suspectedInjection: false,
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
      } else if (imagePerceptualHash || imagePhash) {
        let bestDist = Infinity;
        for (const r of recentReports) {
          if (
            normalizeText(r.ocrText || '') ||
            normalizeText(r.textContent || '') !== incomingCleanTextNorm ||
            normalizeText(r.studentNote || '') !== incomingNoteNorm
          ) {
            continue;
          }
          const dDist =
            imagePerceptualHash && r.imagePerceptualHash
              ? hammingDistanceHex(imagePerceptualHash, r.imagePerceptualHash)
              : Infinity;
          const pDist =
            imagePhash && r.imagePhash
              ? hammingDistanceHex(imagePhash, r.imagePhash)
              : Infinity;
          const dMatched = dDist <= 3;
          const pMatched = pDist <= 6;
          const dualCropMatched = dDist <= 12 && pDist <= 16;
          if (!dMatched && !pMatched && !dualCropMatched) continue;
          const matchedDist = Math.min(
            dMatched ? dDist : Infinity,
            pMatched ? pDist : Infinity,
            dualCropMatched ? Math.round((dDist + pDist) / 2) : Infinity
          );
          if (matchedDist < bestDist) {
            bestDist = matchedDist;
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
        imagePhash,
        forensics,
        contentHash,
        contentTokens,
        isDuplicate: true,
        duplicateOfTokenId: simMatchedReport.tokenId,
        duplicateReason: simMatchedReason,
        similarityScore: simMatchedSimilarity,
        cached: true,
        usedFallback: false,
        blockedByFirewall: false,
        isOffTopic: false,
        suspectedInjection: false,
        modelUsed: 'dedup-cache',
      };
    }

    const cacheKey = computeAnalyzeCacheKey(aiInputText, ocrText, imageHash);
    const lruHit = getCachedAnalysis(cacheKey);
    if (lruHit) {
      if (typeof onStage === 'function') {
        onStage('cache_hit', 'Tìm thấy kết quả tức thì từ bộ nhớ đệm SHA-256...', 96);
      }
      const guardedHit = guardAiAnalysisOutput(lruHit.analysis);
      return {
        analysis: guardedHit,
        ocrText,
        ocrMeta,
        imageHash,
        imagePerceptualHash,
        imagePhash,
        forensics,
        contentHash,
        contentTokens,
        isDuplicate: false,
        duplicateOfTokenId: null,
        duplicateReason: null,
        similarityScore: 0,
        cached: true,
        usedFallback: false,
        blockedByFirewall: Boolean(guardedHit.is_off_topic || guardedHit.suspected_injection),
        isOffTopic: Boolean(guardedHit.is_off_topic),
        suspectedInjection: Boolean(guardedHit.suspected_injection),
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
      const fallbackAnalysis = guardAiAnalysisOutput(
        buildFallbackAnalysis({ text: aiInputText, ocrText })
      );
      return {
        analysis: fallbackAnalysis,
        ocrText,
        ocrMeta,
        imageHash,
        imagePerceptualHash,
        imagePhash,
        forensics,
        contentHash,
        contentTokens,
        isDuplicate: false,
        duplicateOfTokenId: null,
        duplicateReason: null,
        similarityScore: 0,
        cached: false,
        usedFallback: true,
        blockedByFirewall: false,
        isOffTopic: false,
        suspectedInjection: false,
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
      let rawAnalysis;
      if (typeof aiRunner.analyzeStream === 'function' && typeof onPartial === 'function') {
        rawAnalysis = await aiRunner.analyzeStream({
          text: aiInputText,
          ocrText,
          signal,
          onPartial,
        });
      } else {
        rawAnalysis = await aiRunner.analyze({
          text: aiInputText,
          ocrText,
        });
      }

      const modelUsed = rawAnalysis?.__modelUsed || geminiModel;
      const analysis = guardAiAnalysisOutput(rawAnalysis);
      const isFlagged = Boolean(analysis.is_off_topic || analysis.suspected_injection);
      if (!isFlagged) {
        setCachedAnalysis(cacheKey, analysis, modelUsed);
      }

      return {
        analysis,
        ocrText,
        ocrMeta,
        imageHash,
        imagePerceptualHash,
        imagePhash,
        forensics,
        contentHash,
        contentTokens,
        isDuplicate: false,
        duplicateOfTokenId: null,
        duplicateReason: null,
        similarityScore: 0,
        cached: false,
        usedFallback: false,
        blockedByFirewall: isFlagged,
        isOffTopic: Boolean(analysis.is_off_topic),
        suspectedInjection: Boolean(analysis.suspected_injection),
        modelUsed,
      };
    } catch (error) {
      if (!allowFallback) {
        throw error;
      }
      const fallbackAnalysis = guardAiAnalysisOutput(
        buildFallbackAnalysis({ text: aiInputText, ocrText })
      );
      return {
        analysis: fallbackAnalysis,
        ocrText,
        ocrMeta,
        imageHash,
        imagePerceptualHash,
        imagePhash,
        forensics,
        contentHash,
        contentTokens,
        isDuplicate: false,
        duplicateOfTokenId: null,
        duplicateReason: null,
        similarityScore: 0,
        cached: false,
        usedFallback: true,
        blockedByFirewall: false,
        isOffTopic: false,
        suspectedInjection: false,
        modelUsed: 'local-firstaid-fallback',
      };
    }
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  const isProduction = process.env.NODE_ENV === 'production';
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com'],
          imgSrc: ["'self'", 'data:', 'blob:'],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          frameAncestors: ["'self'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
        },
      },
      xFrameOptions: { action: 'sameorigin' },
      xContentTypeOptions: true,
      referrerPolicy: { policy: 'no-referrer' },
      strictTransportSecurity: isProduction ? { maxAge: 31536000, includeSubDomains: true } : false,
      crossOriginEmbedderPolicy: false,
    })
  );

  const rawAllowedOrigins =
    options.allowedOrigins !== undefined
      ? options.allowedOrigins
      : process.env.ALLOWED_ORIGINS || '';
  const allowedOriginSet = new Set(
    String(rawAllowedOrigins)
      .split(',')
      .map((origin) => origin.trim().replace(/\/+$/, ''))
      .filter(Boolean)
  );

  function isOriginAuthorized(originHeader, req) {
    if (!originHeader) return true;
    let parsedOrigin;
    try {
      parsedOrigin = new URL(String(originHeader));
    } catch {
      return false;
    }
    const normalizedOrigin = `${parsedOrigin.protocol}//${parsedOrigin.host}`;
    if (allowedOriginSet.has(normalizedOrigin) || allowedOriginSet.has(String(originHeader).trim())) {
      return true;
    }
    const reqHost = String(req.get('host') || '').trim();
    if (reqHost && parsedOrigin.host === reqHost) {
      return true;
    }
    return false;
  }

  app.use((req, res, next) => {
    const originHeader = req.headers.origin;
    if (originHeader && !isOriginAuthorized(originHeader, req)) {
      return res.status(403).json({
        ok: false,
        code: 'CORS_FORBIDDEN',
        error: 'Origin không được phép truy cập API này.',
      });
    }
    return cors({
      origin: (reqOrigin, cb) => cb(null, !reqOrigin || isOriginAuthorized(reqOrigin, req)),
      credentials: true,
      methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
    })(req, res, next);
  });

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
  app.use(sanitizeNoSqlPayload());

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
  function getSafeGuardMeta() {
    return {
      enabled: true,
      windowMs: Number(process.env.GUARD_WINDOW_MS) || 10 * 60 * 1000,
      reportMaxReq: Number(process.env.GUARD_REPORT_MAX_REQ) || 25,
      chatMaxReq: Number(process.env.GUARD_CHAT_MAX_REQ) || 40,
      analyzeCache: analyzeCache.stats(),
    };
  }

  app.get('/api/health', async (_req, res) => {
    const dbOk = await db.ping();
    res.json({
      ok: dbOk,
      db: dbOk ? 'connected' : 'error',
      dbMode: db.mode || 'mongodb',
      model: geminiModel,
      ocrEnabled: Boolean(ocrService?.enabled),
      nativeLoaded: Boolean(nativeCore.isNativeLoaded?.()),
      guard: getSafeGuardMeta(),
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
      nativeLoaded: Boolean(nativeCore.isNativeLoaded?.()),
      guard: getSafeGuardMeta(),
    });
  });

  // ==================== PHÂN HỆ A: STUDENT PORTAL (100% ẨN DANH) ====================
  function sendGuardRejection(res, guardResult) {
    if (guardResult.retryAfterSeconds) {
      res.setHeader('Retry-After', String(guardResult.retryAfterSeconds));
    }
    return res.status(guardResult.status || 429).json({
      ok: false,
      code: guardResult.code || 'RATE_LIMITED',
      retryAfterSeconds: guardResult.retryAfterSeconds,
      error: guardResult.error || 'Yêu cầu tạm thời bị giới hạn. Vui lòng thử lại sau giây lát.',
    });
  }

  async function validateAndGuardAnalyzeRequest(req) {
    const parsed = AnalyzeRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return { status: 400, code: 'VALIDATION_ERROR', error: 'Dữ liệu gửi lên không hợp lệ.' };
    }
    const hpWebsite = String(parsed.data.hp_website || '').trim();
    if (hpWebsite) {
      return { status: 400, code: 'BOT_DETECTED', error: 'Yêu cầu không hợp lệ.' };
    }

    const text = sanitizeXssText(parsed.data.text || '').trim();
    const rawImage = parsed.data.imageDataUrl || null;
    if (!text && !rawImage) {
      return {
        status: 400,
        code: 'EMPTY_INPUT',
        error: 'Vui lòng nhập nội dung sự việc hoặc tải ảnh chụp màn hình bằng chứng.',
      };
    }

    const layer1Scan = scanPromptInjection({ text });
    if (layer1Scan.blocked) {
      const rateCheck = localGuard.checkRateLimitOnly(req, 'analyze');
      if (!rateCheck.allowed) {
        return {
          status: rateCheck.status || 429,
          code: rateCheck.code || 'RATE_LIMITED',
          retryAfterSeconds: rateCheck.retryAfterSeconds,
          error: rateCheck.error,
        };
      }
      return {
        ok: true,
        text,
        parsedImage: null,
        imageInspection: null,
        forensics: { ...EMPTY_FORENSICS },
        layer1Blocked: true,
      };
    }

    const guardRes = localGuard.evaluate({
      req,
      kind: 'analyze',
      text,
      hasImage: Boolean(rawImage),
      hpValue: hpWebsite,
    });
    if (!guardRes.allowed) {
      return {
        status: guardRes.status || 400,
        code: guardRes.code || 'SPAM_BLOCKED',
        retryAfterSeconds: guardRes.retryAfterSeconds,
        error: guardRes.error,
      };
    }

    let parsedImage = null;
    let imageInspection = null;
    let forensics = { ...EMPTY_FORENSICS };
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
      const imgCheck = await inspectUploadedImage(parsedImage.buffer, MAX_IMAGE_BYTES);
      if (!imgCheck.ok) {
        return {
          status: imgCheck.status,
          code: imgCheck.code,
          error: imgCheck.error,
        };
      }
      imageInspection = imgCheck.inspection;
      forensics = imgCheck.forensics;
    }

    return { ok: true, text, parsedImage, imageInspection, forensics, layer1Blocked: false };
  }

  app.post('/api/analyze', async (req, res) => {
    const startedAt = Date.now();
    const checked = await validateAndGuardAnalyzeRequest(req);
    if (!checked.ok) {
      return sendGuardRejection(res, checked);
    }

    if (checked.layer1Blocked) {
      return res.json({
        ok: true,
        cached: false,
        usedFallback: false,
        is_off_topic: true,
        suspected_injection: true,
        blocked_by_firewall: true,
        latencyMs: Date.now() - startedAt,
        modelUsed: 'prompt-defense-layer1',
        ocrText: '',
        ocrMeta: { confidence: 0, durationMs: 0, darkModeInverted: false, fromCache: false },
        forensics: checked.forensics,
        deduplication: {
          isDuplicate: false,
          duplicateOfTokenId: null,
          reason: null,
          similarity: 0,
        },
        analysis: buildLayer1RefusalAnalysis(),
      });
    }

    try {
      const result = await runAnalysisPipeline({
        text: checked.text,
        parsedImage: checked.parsedImage,
        imageInspection: checked.imageInspection,
        allowFallback: false,
      });

      return res.json({
        ok: true,
        cached: result.cached,
        usedFallback: result.usedFallback,
        is_off_topic: Boolean(result.isOffTopic),
        suspected_injection: Boolean(result.suspectedInjection),
        blocked_by_firewall: Boolean(result.blockedByFirewall),
        latencyMs: Date.now() - startedAt,
        modelUsed: result.modelUsed,
        ocrText: result.ocrText,
        ocrMeta: result.ocrMeta,
        forensics: result.forensics,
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
    const checked = await validateAndGuardAnalyzeRequest(req);
    if (!checked.ok) {
      return sendGuardRejection(res, checked);
    }

    if (checked.layer1Blocked) {
      initSseResponse(res);
      sendSseEvent(res, 'stage', {
        step: 'done',
        label: 'Hoàn tất kiểm tra an toàn ngữ cảnh',
        percent: 100,
        elapsedMs: Date.now() - startedAt,
      });
      sendSseEvent(res, 'done', {
        ok: true,
        cached: false,
        usedFallback: false,
        is_off_topic: true,
        suspected_injection: true,
        blocked_by_firewall: true,
        latencyMs: Date.now() - startedAt,
        modelUsed: 'prompt-defense-layer1',
        ocrText: '',
        ocrMeta: { confidence: 0, durationMs: 0, darkModeInverted: false, fromCache: false },
        forensics: checked.forensics,
        deduplication: {
          isDuplicate: false,
          duplicateOfTokenId: null,
          reason: null,
          similarity: 0,
        },
        analysis: buildLayer1RefusalAnalysis(),
      });
      return res.end();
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
        imageInspection: checked.imageInspection,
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
        is_off_topic: Boolean(result.isOffTopic),
        suspected_injection: Boolean(result.suspectedInjection),
        blocked_by_firewall: Boolean(result.blockedByFirewall),
        latencyMs: elapsed(),
        modelUsed: result.modelUsed,
        ocrText: result.ocrText,
        ocrMeta: result.ocrMeta,
        forensics: result.forensics,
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
   * Nhập nội dung / ảnh -> Magic Bytes & Forensics -> OCR + Layer 1 Firewall + Lọc trùng + Cloud AI -> Lưu MongoDB + Cấp Token ID + Real-time Alert nếu Mức 3.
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
      imagePhash: pipelineResult.imagePhash || null,
      authenticityScore: pipelineResult.forensics?.authenticityScore ?? 100,
      suspectedAiOrEdited: Boolean(pipelineResult.forensics?.suspectedAiOrEdited),
      forensicsReasons: pipelineResult.forensics?.reasons || [],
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
        authenticityScore: report.authenticityScore,
        suspectedAiOrEdited: report.suspectedAiOrEdited,
        createdAt: report.createdAt,
      });
    } else {
      broadcastCounselorEvent('new_report', {
        tokenId: report.tokenId,
        riskLevel: report.riskLevel,
        category: report.category,
        authenticityScore: report.authenticityScore,
        suspectedAiOrEdited: report.suspectedAiOrEdited,
        createdAt: report.createdAt,
      });
    }

    return report;
  }

  async function validateAndGuardReportRequest(req) {
    const parsed = SubmitReportSchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        code: 'VALIDATION_ERROR',
        error: 'Thông tin báo cáo không hợp lệ.',
      };
    }

    const hpWebsite = String(parsed.data.hp_website || '').trim();
    if (hpWebsite) {
      return { status: 400, code: 'BOT_DETECTED', error: 'Yêu cầu không hợp lệ.' };
    }

    const { grade_level, text, student_note, imageDataUrl } = parsed.data;
    const cleanText = sanitizeXssText(text).trim();
    const cleanNote = sanitizeXssText(student_note).trim();

    if (!cleanText && !cleanNote && !imageDataUrl) {
      return {
        status: 400,
        code: 'EMPTY_REPORT',
        error: 'Vui lòng nhập mô tả sự việc hoặc đính kèm ảnh chụp màn hình.',
      };
    }

    const layer1Scan = scanPromptInjection({ text: cleanText, studentNote: cleanNote });
    if (layer1Scan.blocked) {
      const rateCheck = localGuard.checkRateLimitOnly(req, 'report');
      if (!rateCheck.allowed) {
        return {
          status: rateCheck.status || 429,
          code: rateCheck.code || 'RATE_LIMITED',
          retryAfterSeconds: rateCheck.retryAfterSeconds,
          error: rateCheck.error,
        };
      }
      return {
        status: 400,
        code: 'PROMPT_INJECTION_BLOCKED',
        is_off_topic: true,
        suspected_injection: true,
        blocked_by_firewall: true,
        reply: STANDARD_REFUSAL_MESSAGE,
        error: STANDARD_REFUSAL_MESSAGE,
      };
    }

    const guardRes = localGuard.evaluate({
      req,
      kind: 'report',
      text: cleanText,
      studentNote: cleanNote,
      hasImage: Boolean(imageDataUrl),
      hpValue: hpWebsite,
    });
    if (!guardRes.allowed) {
      return {
        status: guardRes.status || 400,
        code: guardRes.code || 'SPAM_BLOCKED',
        retryAfterSeconds: guardRes.retryAfterSeconds,
        error: guardRes.error,
      };
    }

    let parsedImage = null;
    let imageInspection = null;
    let forensics = { ...EMPTY_FORENSICS };
    if (imageDataUrl) {
      try {
        parsedImage = parseImageDataUrl(imageDataUrl, MAX_STORED_IMAGE_BYTES);
      } catch (err) {
        return {
          status: err.status || 400,
          code: 'INVALID_IMAGE',
          error: err.message,
        };
      }
      const imgCheck = await inspectUploadedImage(parsedImage.buffer, MAX_STORED_IMAGE_BYTES);
      if (!imgCheck.ok) {
        return {
          status: imgCheck.status,
          code: imgCheck.code,
          error: imgCheck.error,
        };
      }
      imageInspection = imgCheck.inspection;
      forensics = imgCheck.forensics;
    }

    return {
      ok: true,
      grade_level,
      cleanText,
      cleanNote,
      parsedImage,
      imageInspection,
      forensics,
    };
  }

  app.post('/api/reports', async (req, res, next) => {
    const startedAt = Date.now();
    const checked = await validateAndGuardReportRequest(req);
    if (!checked.ok) {
      if (checked.retryAfterSeconds) {
        res.setHeader('Retry-After', String(checked.retryAfterSeconds));
      }
      return res.status(checked.status).json({
        ok: false,
        code: checked.code,
        is_off_topic: checked.is_off_topic,
        suspected_injection: checked.suspected_injection,
        blocked_by_firewall: checked.blocked_by_firewall,
        reply: checked.reply,
        retryAfterSeconds: checked.retryAfterSeconds,
        error: checked.error,
      });
    }

    try {
      const pipelineResult = await runAnalysisPipeline({
        text: checked.cleanText,
        studentNote: checked.cleanNote,
        parsedImage: checked.parsedImage,
        imageInspection: checked.imageInspection,
        allowFallback: true,
      });

      if (pipelineResult.blockedByFirewall) {
        return res.status(400).json({
          ok: false,
          code: 'PROMPT_INJECTION_BLOCKED',
          is_off_topic: true,
          suspected_injection: true,
          blocked_by_firewall: true,
          reply: STANDARD_REFUSAL_MESSAGE,
          error: STANDARD_REFUSAL_MESSAGE,
        });
      }

      const report = await persistReportAndBroadcast({
        gradeLevel: checked.grade_level,
        textContent: checked.cleanText,
        studentNote: checked.cleanNote,
        evidenceImage: checked.parsedImage ? checked.parsedImage.normalizedDataUrl : null,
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
        forensics: pipelineResult.forensics,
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
          authenticityScore: report.authenticityScore,
          suspectedAiOrEdited: report.suspectedAiOrEdited,
          forensicsReasons: report.forensicsReasons,
          createdAt: report.createdAt,
        },
      });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/reports/stream', async (req, res) => {
    const startedAt = Date.now();
    const checked = await validateAndGuardReportRequest(req);
    if (!checked.ok) {
      if (checked.retryAfterSeconds) {
        res.setHeader('Retry-After', String(checked.retryAfterSeconds));
      }
      return res.status(checked.status).json({
        ok: false,
        code: checked.code,
        is_off_topic: checked.is_off_topic,
        suspected_injection: checked.suspected_injection,
        blocked_by_firewall: checked.blocked_by_firewall,
        reply: checked.reply,
        retryAfterSeconds: checked.retryAfterSeconds,
        error: checked.error,
      });
    }

    initSseResponse(res);
    const abortController = attachSseAbort(res);
    const elapsed = () => Date.now() - startedAt;

    sendSseEvent(res, 'stage', {
      step: 'optimize',
      label: 'Đang băm ảnh SHA-256 / dHash / pHash & kiểm tra chống trùng lặp...',
      percent: 18,
      elapsedMs: elapsed(),
    });

    try {
      let sentFirstAidStage = false;
      const pipelineResult = await runAnalysisPipeline({
        text: checked.cleanText,
        studentNote: checked.cleanNote,
        parsedImage: checked.parsedImage,
        imageInspection: checked.imageInspection,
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

      if (pipelineResult.blockedByFirewall) {
        sendSseEvent(res, 'error', {
          ok: false,
          status: 400,
          code: 'PROMPT_INJECTION_BLOCKED',
          is_off_topic: true,
          suspected_injection: true,
          blocked_by_firewall: true,
          reply: STANDARD_REFUSAL_MESSAGE,
          error: STANDARD_REFUSAL_MESSAGE,
        });
        return res.end();
      }

      const report = await persistReportAndBroadcast({
        gradeLevel: checked.grade_level,
        textContent: checked.cleanText,
        studentNote: checked.cleanNote,
        evidenceImage: checked.parsedImage ? checked.parsedImage.normalizedDataUrl : null,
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
        forensics: pipelineResult.forensics,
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
          authenticityScore: report.authenticityScore,
          suspectedAiOrEdited: report.suspectedAiOrEdited,
          forensicsReasons: report.forensicsReasons,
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

    const { grade_level, reported_text, ocr_text, student_note, evidence_image, hp_website, analysis } =
      parsedBody.data;

    if (String(hp_website || '').trim()) {
      return res.status(400).json({ ok: false, code: 'BOT_DETECTED', error: 'Yêu cầu không hợp lệ.' });
    }

    const cleanReported = sanitizeXssText(reported_text).trim();
    const cleanOcr = sanitizeXssText(ocr_text).trim();
    const cleanNote = sanitizeXssText(student_note).trim();

    if (!cleanReported && !evidence_image && !cleanNote) {
      return res.status(400).json({
        ok: false,
        code: 'EMPTY_REPORT',
        error: 'Hồ sơ cần có nội dung hoặc ảnh bằng chứng kèm theo.',
      });
    }

    const layer1Scan = scanPromptInjection({
      text: cleanReported,
      studentNote: cleanNote,
      ocrText: cleanOcr,
    });
    if (layer1Scan.blocked) {
      const rateCheck = localGuard.checkRateLimitOnly(req, 'report');
      if (!rateCheck.allowed) {
        return sendGuardRejection(res, rateCheck);
      }
      return res.status(400).json({
        ok: false,
        code: 'PROMPT_INJECTION_BLOCKED',
        is_off_topic: true,
        suspected_injection: true,
        blocked_by_firewall: true,
        reply: STANDARD_REFUSAL_MESSAGE,
        error: STANDARD_REFUSAL_MESSAGE,
      });
    }

    const guardRes = localGuard.evaluate({
      req,
      kind: 'report',
      text: cleanReported,
      studentNote: cleanNote,
      hasImage: Boolean(evidence_image),
      hpValue: hp_website,
    });
    if (!guardRes.allowed) {
      return sendGuardRejection(res, guardRes);
    }

    let parsedImage = null;
    let imageInspection = null;
    let forensics = { ...EMPTY_FORENSICS };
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
      const imgCheck = await inspectUploadedImage(parsedImage.buffer, MAX_STORED_IMAGE_BYTES);
      if (!imgCheck.ok) {
        return res.status(imgCheck.status).json({
          ok: false,
          code: imgCheck.code,
          error: imgCheck.error,
        });
      }
      imageInspection = imgCheck.inspection;
      forensics = imgCheck.forensics;
    }

    try {
      const imageHash = parsedImage ? imageInspection?.sha256 || computeSha256(parsedImage.buffer) : null;
      let imagePerceptualHash = parsedImage ? imageInspection?.dhash || null : null;
      if (parsedImage && !imagePerceptualHash) {
        try {
          imagePerceptualHash = await computeImageDHash(parsedImage.buffer);
        } catch {
          imagePerceptualHash = null;
        }
      }
      const imagePhash = parsedImage ? imageInspection?.phash || null : null;
      const combined = [cleanReported, cleanNote, cleanOcr].filter(Boolean).join('\n').trim();
      const contentHash = computeContentHash(combined);
      const contentTokens = tokenizeText(combined);
      const guardedAnalysis = guardAiAnalysisOutput({
        ...analysis,
        evidence_excerpt: sanitizeXssText(analysis.evidence_excerpt || ''),
        detected_signals: sanitizeXssText(analysis.detected_signals || ''),
        legal_psych_impact: sanitizeXssText(analysis.legal_psych_impact || ''),
        psychological_first_aid: sanitizeXssText(analysis.psychological_first_aid || ''),
        actionable_steps: Array.isArray(analysis.actionable_steps)
          ? analysis.actionable_steps.map((s) => sanitizeXssText(s))
          : [],
      });

      const report = await persistReportAndBroadcast({
        gradeLevel: grade_level,
        textContent: cleanReported,
        studentNote: cleanNote,
        evidenceImage: parsedImage ? parsedImage.normalizedDataUrl : null,
        pipelineResult: {
          ocrText: cleanOcr,
          imageHash,
          imagePerceptualHash,
          imagePhash,
          forensics,
          contentHash,
          contentTokens,
          isDuplicate: false,
          duplicateOfTokenId: null,
          duplicateReason: null,
          analysis: guardedAnalysis,
        },
      });

      return res.status(201).json({
        ok: true,
        forensics,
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

    const hpWebsite = String(parsed.data.hp_website || '').trim();
    if (hpWebsite) {
      return res.status(400).json({ ok: false, code: 'BOT_DETECTED', error: 'Yêu cầu không hợp lệ.' });
    }

    const cleanContent = sanitizeXssText(parsed.data.content).trim();
    if (!cleanContent) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: 'Nội dung tin nhắn không hợp lệ.',
      });
    }

    const layer1Scan = scanPromptInjection({ message: cleanContent });
    if (layer1Scan.blocked) {
      const rateCheck = localGuard.checkRateLimitOnly(req, 'message');
      if (!rateCheck.allowed) {
        return sendGuardRejection(res, rateCheck);
      }
      return res.json({
        ok: true,
        is_off_topic: true,
        suspected_injection: true,
        blocked_by_firewall: true,
        reply: STANDARD_REFUSAL_MESSAGE,
        message: null,
        aiMessage: null,
      });
    }

    const guardRes = localGuard.evaluate({
      req,
      kind: 'message',
      text: cleanContent,
      hpValue: hpWebsite,
      allowShortReply: true,
    });
    if (!guardRes.allowed) {
      return sendGuardRejection(res, guardRes);
    }

    try {
      const added = await db.addMessage(tokenId, 'STUDENT', cleanContent);
      if (!added) {
        return res.status(404).json({
          ok: false,
          code: 'NOT_FOUND',
          error: 'Không tìm thấy hồ sơ với mã này.',
        });
      }

      let aiMessage = null;
      if (parsed.data.askAi) {
        let aiReply = buildInstantChatFirstAid(cleanContent);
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
              message: cleanContent,
              history,
            });
            if (chatRes?.reply) {
              aiReply = guardAiChatOutput(chatRes.reply).reply;
            }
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
  function validateAndGuardChatRequest(req) {
    const parsed = ChatRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return {
        status: 400,
        code: 'VALIDATION_ERROR',
        error: parsed.error.issues[0]?.message || 'Câu hỏi không hợp lệ.',
      };
    }

    const hpWebsite = String(parsed.data.hp_website || '').trim();
    if (hpWebsite) {
      return { status: 400, code: 'BOT_DETECTED', error: 'Yêu cầu không hợp lệ.' };
    }

    const cleanMessage = sanitizeXssText(parsed.data.message).trim();
    if (!cleanMessage) {
      return {
        status: 400,
        code: 'VALIDATION_ERROR',
        error: 'Vui lòng nhập câu hỏi.',
      };
    }

    const cleanHistory = Array.isArray(parsed.data.history)
      ? parsed.data.history
          .map((turn) => ({
            role: turn.role,
            text: sanitizeXssText(turn.text).trim(),
          }))
          .filter((turn) => turn.text.length > 0)
      : [];

    const layer1Scan = scanPromptInjection({
      message: cleanMessage,
      history: cleanHistory,
    });
    if (layer1Scan.blocked) {
      const rateCheck = localGuard.checkRateLimitOnly(req, 'chat');
      if (!rateCheck.allowed) {
        return {
          status: rateCheck.status || 429,
          code: rateCheck.code || 'RATE_LIMITED',
          retryAfterSeconds: rateCheck.retryAfterSeconds,
          error: rateCheck.error,
        };
      }
      return {
        ok: true,
        cleanMessage,
        cleanHistory,
        previousInteractionId: parsed.data.previousInteractionId || null,
        layer1Blocked: true,
      };
    }

    const guardRes = localGuard.evaluate({
      req,
      kind: 'chat',
      text: cleanMessage,
      hpValue: hpWebsite,
      allowShortReply: false,
    });
    if (!guardRes.allowed) {
      return {
        status: guardRes.status || 400,
        code: guardRes.code || 'SPAM_BLOCKED',
        retryAfterSeconds: guardRes.retryAfterSeconds,
        error: guardRes.error,
      };
    }

    return {
      ok: true,
      cleanMessage,
      cleanHistory,
      previousInteractionId: parsed.data.previousInteractionId || null,
      layer1Blocked: false,
    };
  }

  app.post('/api/chat', async (req, res) => {
    const startedAt = Date.now();
    const checked = validateAndGuardChatRequest(req);
    if (!checked.ok) {
      return sendGuardRejection(res, checked);
    }

    if (checked.layer1Blocked) {
      return res.json({
        ok: true,
        usedFallback: false,
        is_off_topic: true,
        suspected_injection: true,
        blocked_by_firewall: true,
        latencyMs: Date.now() - startedAt,
        modelUsed: 'prompt-defense-layer1',
        reply: STANDARD_REFUSAL_MESSAGE,
        interactionId: null,
      });
    }

    const instantFirstAid = buildInstantChatFirstAid(checked.cleanMessage);
    if (!apiKeyPool.hasKeys() && !hasCustomAiRunner) {
      return res.json({
        ok: true,
        usedFallback: true,
        is_off_topic: false,
        suspected_injection: false,
        blocked_by_firewall: false,
        latencyMs: Date.now() - startedAt,
        modelUsed: 'local-firstaid-24x7',
        reply: instantFirstAid,
        interactionId: null,
      });
    }

    try {
      const result = await aiRunner.chat({
        message: checked.cleanMessage,
        previousInteractionId: checked.previousInteractionId,
        history: checked.cleanHistory,
      });
      const guarded = guardAiChatOutput(result.reply);
      const isOffTopic = Boolean(result.is_off_topic || guarded.is_off_topic);
      const isGuarded = Boolean(result.guarded || guarded.guarded);
      return res.json({
        ok: true,
        usedFallback: false,
        is_off_topic: isOffTopic,
        suspected_injection: isGuarded,
        blocked_by_firewall: isGuarded,
        latencyMs: Date.now() - startedAt,
        modelUsed: result.modelUsed || geminiModel,
        reply: guarded.reply,
        interactionId: isGuarded ? null : result.interactionId,
      });
    } catch {
      return res.json({
        ok: true,
        usedFallback: true,
        is_off_topic: false,
        suspected_injection: false,
        blocked_by_firewall: false,
        latencyMs: Date.now() - startedAt,
        modelUsed: 'local-firstaid-24x7',
        reply: instantFirstAid,
        interactionId: null,
      });
    }
  });

  app.post('/api/chat/stream', async (req, res) => {
    const startedAt = Date.now();
    const checked = validateAndGuardChatRequest(req);
    if (!checked.ok) {
      return sendGuardRejection(res, checked);
    }

    initSseResponse(res);
    const abortController = attachSseAbort(res);

    if (checked.layer1Blocked) {
      sendSseEvent(res, 'delta', { text: STANDARD_REFUSAL_MESSAGE });
      sendSseEvent(res, 'done', {
        ok: true,
        usedFallback: false,
        is_off_topic: true,
        suspected_injection: true,
        blocked_by_firewall: true,
        latencyMs: Date.now() - startedAt,
        modelUsed: 'prompt-defense-layer1',
        reply: STANDARD_REFUSAL_MESSAGE,
        interactionId: null,
      });
      return res.end();
    }

    const instantFirstAid = buildInstantChatFirstAid(checked.cleanMessage);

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
        is_off_topic: false,
        suspected_injection: false,
        blocked_by_firewall: false,
        latencyMs: Date.now() - startedAt,
        modelUsed: 'local-firstaid-24x7',
        reply: instantFirstAid,
        interactionId: null,
      });
      return res.end();
    }

    try {
      let result;
      let streamedUnsafe = false;
      let streamedAccum = '';
      if (typeof aiRunner.chatStream === 'function') {
        result = await aiRunner.chatStream({
          message: checked.cleanMessage,
          previousInteractionId: checked.previousInteractionId,
          history: checked.cleanHistory,
          signal: abortController.signal,
          onDelta: (deltaText) => {
            streamedAccum += deltaText;
            if (guardAiChatOutput(streamedAccum).guarded) {
              streamedUnsafe = true;
            } else if (!streamedUnsafe) {
              sendSseEvent(res, 'delta', { text: deltaText });
            }
          },
        });
      } else {
        result = await aiRunner.chat({
          message: checked.cleanMessage,
          previousInteractionId: checked.previousInteractionId,
          history: checked.cleanHistory,
        });
        const preCheck = guardAiChatOutput(result.reply);
        if (!preCheck.guarded) {
          sendSseEvent(res, 'delta', { text: preCheck.reply });
        }
      }

      if (abortController.signal.aborted) return res.end();
      const guarded = guardAiChatOutput(result.reply);
      const isOffTopic = Boolean(result.is_off_topic || guarded.is_off_topic);
      const isGuarded = Boolean(result.guarded || guarded.guarded);
      if (isGuarded) {
        sendSseEvent(res, 'delta', { text: guarded.reply });
      }
      sendSseEvent(res, 'done', {
        ok: true,
        usedFallback: false,
        is_off_topic: isOffTopic,
        suspected_injection: isGuarded,
        blocked_by_firewall: isGuarded,
        latencyMs: Date.now() - startedAt,
        modelUsed: result.modelUsed || geminiModel,
        reply: guarded.reply,
        interactionId: isGuarded ? null : result.interactionId,
      });
      return res.end();
    } catch {
      if (abortController.signal.aborted) return res.end();
      sendSseEvent(res, 'delta', { text: instantFirstAid });
      sendSseEvent(res, 'done', {
        ok: true,
        usedFallback: true,
        is_off_topic: false,
        suspected_injection: false,
        blocked_by_firewall: false,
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
      const rawStatus =
        req.query.status === undefined
          ? undefined
          : typeof req.query.status !== 'string'
            ? '__INVALID__'
            : req.query.status.trim() === ''
              ? undefined
              : req.query.status.trim().toLowerCase();
      const rawRisk =
        req.query.riskLevel === undefined
          ? undefined
          : typeof req.query.riskLevel !== 'string' && typeof req.query.riskLevel !== 'number'
            ? '__INVALID__'
            : String(req.query.riskLevel).trim() === ''
              ? undefined
              : req.query.riskLevel;
      const qParsed = DashboardQuerySchema.safeParse({
        status: rawStatus,
        riskLevel: rawRisk,
      });
      if (!qParsed.success) {
        return res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          error: 'Tham số lọc dashboard không hợp lệ.',
        });
      }

      const { reports, analytics } = await db.getDashboardData({
        status: qParsed.data.status || '',
        riskLevel: qParsed.data.riskLevel ?? null,
      });

      return res.json({
        ok: true,
        user: req.user,
        analytics,
        reports,
        tickets: reports,
      });
    } catch (err) {
      return next(err);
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

    const cleanContent = sanitizeXssText(parsed.data.content).trim();
    if (!cleanContent) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: 'Nội dung phản hồi không hợp lệ.',
      });
    }

    try {
      const rolePrefix = req.user.role === 'SUPER_ADMIN' ? 'Tổ trưởng' : 'Tư vấn viên';
      const added = await db.addMessage(tokenId, 'COUNSELOR', cleanContent, {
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

    const cleanFullName = sanitizeXssText(parsed.data.fullName).trim();
    if (cleanFullName.length < 2) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: 'Họ tên không hợp lệ.',
      });
    }

    try {
      const passwordHash = await hashPassword(parsed.data.password);
      const user = await db.createUser({
        username: parsed.data.username,
        passwordHash,
        fullName: cleanFullName,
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
    const idParsed = ObjectIdParamSchema.safeParse(req.params.id);
    if (!idParsed.success) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_USER_ID',
        error: 'ID tài khoản không đúng định dạng.',
      });
    }

    const parsed = UpdateUserSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: 'Thông tin cập nhật tài khoản không hợp lệ.',
      });
    }

    const sanitizedUpdates = { ...parsed.data };
    if (sanitizedUpdates.fullName !== undefined) {
      sanitizedUpdates.fullName = sanitizeXssText(sanitizedUpdates.fullName).trim();
      if (sanitizedUpdates.fullName.length < 2) {
        return res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          error: 'Họ tên không hợp lệ.',
        });
      }
    }

    if (String(idParsed.data) === String(req.user.id) && sanitizedUpdates.isActive === false) {
      return res.status(400).json({
        ok: false,
        code: 'SELF_LOCK_FORBIDDEN',
        error: 'Không thể tự khóa tài khoản đang đăng nhập.',
      });
    }

    try {
      const updated = await db.updateUser(idParsed.data, sanitizedUpdates);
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
      const idParsed = ObjectIdParamSchema.safeParse(req.params.id);
      if (!idParsed.success) {
        return res.status(400).json({
          ok: false,
          code: 'INVALID_USER_ID',
          error: 'ID tài khoản không đúng định dạng.',
        });
      }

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
        const updated = await db.updateUserPassword(idParsed.data, passwordHash);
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
    const idParsed = ObjectIdParamSchema.safeParse(req.params.id);
    if (!idParsed.success) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_USER_ID',
        error: 'ID tài khoản không đúng định dạng.',
      });
    }

    if (String(idParsed.data) === String(req.user.id)) {
      return res.status(400).json({
        ok: false,
        code: 'SELF_DELETE_FORBIDDEN',
        error: 'Không thể tự xóa tài khoản đang đăng nhập.',
      });
    }

    try {
      const deleted = await db.deleteUser(idParsed.data);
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
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_JSON',
        error: 'Dữ liệu JSON gửi lên không đúng định dạng.',
      });
    }
    const status = Number(err?.status || err?.statusCode || 500);
    const isProdEnv = process.env.NODE_ENV === 'production';
    let safeMessage = 'Đã xảy ra lỗi hệ thống. Vui lòng thử lại.';
    if (status >= 400 && status < 500 && err?.message) {
      const rawMsg = String(err.message);
      const leaksInternal =
        /([A-Za-z]:\\|\/(?:home|usr|var|app|src|node_modules)\/|mongodb|mongoose|stack|at\s+\S+\s*\()/i.test(
          rawMsg
        );
      if (!leaksInternal && (!isProdEnv || err?.expose !== false)) {
        safeMessage = rawMsg;
      }
    }
    return res.status(status >= 400 && status < 600 ? status : 500).json({
      ok: false,
      code: status >= 500 ? 'INTERNAL_ERROR' : err?.code || 'REQUEST_ERROR',
      error: status >= 500 ? 'Đã xảy ra lỗi hệ thống. Vui lòng thử lại.' : safeMessage,
    });
  });

  return { app, db, ocrService, apiKeyPool, localGuard, analyzeCache };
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
  const { app, ocrService, localGuard, analyzeCache } = createApp({ db });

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
      localGuard?.destroy?.();
      analyzeCache?.destroy?.();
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
