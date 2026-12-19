'use strict';

require('dotenv').config();

const path = require('node:path');
const crypto = require('node:crypto');
const sharp = require('sharp');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const { z } = require('zod');

const { connectMongoDatabase, sanitizeReportForStudent } = require('./database');
const {
  TOKEN_ID_REGEX,
  CASE_CODE_REGEX,
  ALLOWED_STATUSES,
  ALLOWED_TIMEFRAMES,
  ALLOWED_RISK_LEVELS,
  ALLOWED_USER_ROLES,
  normalizeReportStatus,
} = require('./src/db/models');
const { createApiKeyPool, parseGeminiApiKeys } = require('./src/services/apiKeyPool');
const { createOcrService, computeOcrGarbageRatio } = require('./src/services/ocr');
const nativeCore = require('./src/services/nativeCore');
const { createLruTtlCache } = require('./src/services/lruCache');
const {
  PIN_REGEX,
  canonicalizeToken,
  generateCryptographicToken,
  resolveTokenPepper,
  resolveDataEncryptionKey,
  computeTokenHash,
  timingSafeEqualHex,
  hashPin,
  verifyPin,
} = require('./src/services/cryptoVault');
const { ALLOWED_CASE_TAGS, QUICK_REPLY_TEMPLATES } = require('./src/services/replyTemplates');
const {
  sanitizeNoSqlPayload,
  sanitizeXssText,
  createLocalGuardMiddleware,
  createLookupRateLimiter,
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
const {
  detectHeuristicRiskLevel,
  applySafetyFloor,
  buildFallbackAnalysis,
  buildInstantChatFirstAid,
} = require('./src/services/firstAidEngine');
const { createAlertDispatcher } = require('./src/services/alertDispatcher');
const {
  JWT_EXPIRES_SECONDS,
  resolveJwtSecret,
  validateStrongPassword,
  hashPassword,
  verifyPassword,
  signAuthToken,
  setAuthCookie,
  clearAuthCookie,
  createLoginRateLimiter,
  createAuthMiddleware,
  requirePasswordChanged,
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

const ONE_TIME_TOKEN_WARNING =
  'Hệ thống không lưu mã gốc để bảo vệ bạn, hãy cất giữ cẩn thận. Mã này chỉ hiển thị DUY NHẤT 1 LẦN.';

const OptionalPinSchema = z
  .string()
  .trim()
  .refine((v) => v === '' || PIN_REGEX.test(v), 'Mã bảo mật phải gồm 4 đến 6 chữ số.')
  .optional()
  .nullable()
  .transform((v) => (v ? String(v).trim() : ''));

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
  pin: OptionalPinSchema,
  hp_website: z.string().max(500).optional().default(''),
});

const CreateTicketSchema = z.object({
  grade_level: z.enum(['10', '11', '12', 'ANONYMOUS']).default('ANONYMOUS'),
  reported_text: z.string().max(6000).optional().default(''),
  ocr_text: z.string().max(12000).optional().default(''),
  student_note: z.string().max(2000).optional().default(''),
  evidence_image: z.string().max(6 * 1024 * 1024).nullable().optional(),
  pin: OptionalPinSchema,
  hp_website: z.string().max(500).optional().default(''),
  analysis: AnalysisResultSchema,
});

const StudentLookupSchema = z.object({
  tokenId: z.string().trim().min(5, 'Vui lòng nhập mã hồ sơ hợp lệ.').max(64),
  pin: z.string().trim().max(16).optional().nullable(),
});

const StudentMessageSchema = z.object({
  tokenId: z.string().trim().min(5, 'Vui lòng nhập mã hồ sơ hợp lệ.').max(64),
  pin: z.string().trim().max(16).optional().nullable(),
  content: z
    .string()
    .trim()
    .min(1, 'Vui lòng nhập nội dung tin nhắn.')
    .max(4000, 'Tin nhắn tối đa 4.000 ký tự.'),
  askAi: z.boolean().optional().default(false),
  hp_website: z.string().max(500).optional().default(''),
});

const MessageInputSchema = z.object({
  content: z
    .string()
    .trim()
    .min(1, 'Vui lòng nhập nội dung tin nhắn.')
    .max(4000, 'Tin nhắn tối đa 4.000 ký tự.'),
  askAi: z.boolean().optional().default(false),
  markWaitingStudent: z.boolean().optional().default(false),
  hp_website: z.string().max(500).optional().default(''),
});

const StatusUpdateSchema = z.object({
  status: z.enum(ALLOWED_STATUSES),
  reason: z.string().trim().max(600).optional().default(''),
});

const StudentReopenSchema = z.object({
  tokenId: z.string().trim().min(5, 'Vui lòng nhập mã hồ sơ hợp lệ.').max(64),
  pin: z.string().trim().max(16).optional().nullable(),
  content: z
    .string()
    .trim()
    .min(1, 'Vui lòng nhập nội dung bạn cần hỗ trợ thêm.')
    .max(4000, 'Nội dung tối đa 4.000 ký tự.'),
  hp_website: z.string().max(500).optional().default(''),
});

const StudentFeedbackSchema = z.object({
  tokenId: z.string().trim().min(5, 'Vui lòng nhập mã hồ sơ hợp lệ.').max(64),
  pin: z.string().trim().max(16).optional().nullable(),
  rating: z.coerce.number().int().min(1, 'Vui lòng chọn số sao từ 1 đến 5.').max(5),
  criteria: z
    .object({
      speed: z.coerce.number().int().min(1).max(5).default(5),
      empathy: z.coerce.number().int().min(1).max(5).default(5),
      helpfulness: z.coerce.number().int().min(1).max(5).default(5),
    })
    .optional(),
  comment: z.string().trim().max(1500, 'Lời nhắn góp ý tối đa 1.500 ký tự.').optional().default(''),
  hp_website: z.string().max(500).optional().default(''),
});

const StudentDeleteSchema = z.object({
  tokenId: z.string().trim().min(5, 'Vui lòng nhập mã hồ sơ hợp lệ.').max(64),
  pin: z.string().trim().max(16).optional().nullable(),
  confirm: z
    .boolean()
    .refine((val) => val === true, 'Vui lòng xác nhận 2 bước để xóa báo cáo và hủy mã hồ sơ.'),
  reason: z.string().trim().max(400).optional().default(''),
  hp_website: z.string().max(500).optional().default(''),
});

const DeleteProposalSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(3, 'Vui lòng nhập lý do đề xuất xóa (tối thiểu 3 ký tự).')
    .max(600),
});

const AdminSoftDeleteSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(3, 'Vui lòng nhập lý do xóa mềm hồ sơ (tối thiểu 3 ký tự).')
    .max(600),
});

const VaultUnsealSchema = z.object({
  password: z.string().min(1, 'Vui lòng nhập mật khẩu xác thực Tổ trưởng.').max(128),
  reason: z
    .string()
    .trim()
    .min(15, 'Lý do mở niêm phong bằng chứng phải có tối thiểu 15 ký tự.')
    .max(800),
});

const LeaderboardQuerySchema = z.object({
  timeframe: z.enum(ALLOWED_TIMEFRAMES).optional().default('all'),
});

const AssignCaseSchema = z.object({
  counselorUsername: z.string().trim().toLowerCase().max(40).nullable().optional(),
  assignedCounselor: z.string().trim().toLowerCase().max(40).nullable().optional(),
});

const InternalNoteSchema = z.object({
  content: z
    .string()
    .trim()
    .min(1, 'Vui lòng nhập nội dung ghi chú nội bộ.')
    .max(2000, 'Ghi chú nội bộ tối đa 2.000 ký tự.'),
});

const UpdateRiskSchema = z.object({
  riskLevel: z.coerce.number().int().min(1).max(3),
  reason: z
    .string()
    .trim()
    .min(3, 'Vui lòng nhập lý do điều chỉnh mức độ rủi ro (tối thiểu 3 ký tự).')
    .max(600),
});

const UpdateTagsSchema = z.object({
  tags: z.array(z.string().trim().min(1).max(60)).max(12),
});

const SetChatLockSchema = z.object({
  isChatLocked: z.boolean(),
  reason: z.string().trim().max(500).optional().default(''),
});

const AuditLogsQuerySchema = z.object({
  action: z.string().trim().max(64).optional(),
  actorUsername: z.string().trim().max(64).optional(),
  targetCaseCode: z.string().trim().max(64).optional(),
  page: z.coerce.number().int().min(1).max(1000).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(30),
});

const ChangePasswordSchema = z.object({
  currentPassword: z.string().max(128).optional(),
  newPassword: z.string().min(8, 'Mật khẩu mới tối thiểu 8 ký tự.').max(128).optional(),
  password: z.string().min(8, 'Mật khẩu mới tối thiểu 8 ký tự.').max(128).optional(),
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
        'Hệ thống hỗ trợ đang tạm thời gián đoạn, bạn vui lòng thử lại sau ít giây hoặc gọi Tổng đài 111 nhé.',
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
      message: 'Hệ thống đang bận, bạn vui lòng thử lại sau ít giây nhé.',
    };
  }

  if (status === 429 || lower.includes('resource_exhausted') || lower.includes('quota')) {
    return {
      status: 429,
      code: 'RATE_LIMITED',
      message: 'Hệ thống đang bận, bạn vui lòng thử lại sau ít giây nhé.',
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
      message: 'Hệ thống đang bận, bạn vui lòng thử lại sau ít giây nhé.',
    };
  }

  return {
    status: status >= 400 && status < 600 ? status : 502,
    code: 'GEMINI_API_ERROR',
    message: 'Hệ thống đang bận, bạn vui lòng thử lại sau ít giây nhé.',
  };
}

function createApp(options = {}) {
  const db = options.db;
  if (!db) {
    throw new Error('createApp yêu cầu tham số db đã kết nối.');
  }

  const geminiModel = resolveDefaultModel(options.geminiModel);
  const jwtSecret = resolveJwtSecret(options.jwtSecret);
  const tokenPepper = resolveTokenPepper(options.tokenPepper);
  const dataEncryptionKey = resolveDataEncryptionKey(options.dataEncryptionKey);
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

  const alertDispatcher = options.alertDispatcher || createAlertDispatcher();
  const pendingBackgroundTasks = new Set();

  function enqueueBackgroundTask(taskFn) {
    let promise;
    promise = Promise.resolve()
      .then(() => taskFn())
      .catch(() => {})
      .finally(() => {
        pendingBackgroundTasks.delete(promise);
      });
    pendingBackgroundTasks.add(promise);
    return promise;
  }

  async function drainBackgroundTasks() {
    while (pendingBackgroundTasks.size > 0) {
      await Promise.allSettled(Array.from(pendingBackgroundTasks));
    }
  }

  const hasCustomAiRunner = Boolean(options.aiRunner);
  const aiRunner =
    options.aiRunner ||
    createGeminiAiRunner({
      apiKeyPool,
      model: geminiModel,
    });

  const loginLimiter = createLoginRateLimiter(options.loginRateLimit);
  const lookupLimiter = createLookupRateLimiter(options.lookupRateLimit);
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

  function resolveTargetImageFormat(mimeType) {
    if (mimeType === 'image/png') return 'png';
    if (mimeType === 'image/webp') return 'webp';
    return 'jpeg';
  }

  async function inspectUploadedImage(buffer, maxBytes) {
    const inspection = await nativeCore.inspectAndHashImage(buffer, { maxBytes });
    if (!inspection || !inspection.valid) {
      localGuard.recordBlocked?.('blockedImageGate');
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
      localGuard.recordBlocked?.('blockedImageGate');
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

  async function inspectAndPrepareUpload(parsedImage, maxBytes) {
    if (!parsedImage || !Buffer.isBuffer(parsedImage.buffer)) {
      return inspectUploadedImage(Buffer.alloc(0), maxBytes);
    }
    const targetFormat = resolveTargetImageFormat(parsedImage.mimeType);
    const singlePass =
      typeof nativeCore.processImageSinglePass === 'function'
        ? await nativeCore.processImageSinglePass(parsedImage.buffer, {
            maxBytes,
            targetFormat,
            includeOcrPrep: Boolean(ocrService?.enabled),
            includeStrip: true,
          })
        : null;

    if (!singlePass || !singlePass.inspection) {
      return inspectUploadedImage(parsedImage.buffer, maxBytes);
    }

    const inspection = singlePass.inspection;
    if (!inspection.valid) {
      localGuard.recordBlocked?.('blockedImageGate');
      return {
        ok: false,
        status: 400,
        code: inspection.rejectCode || 'INVALID_IMAGE',
        error:
          inspection.rejectMessage ||
          'File ảnh không hợp lệ hoặc bị đổi đuôi giả mạo. Chỉ chấp nhận ảnh chụp màn hình PNG, JPG hoặc WebP thật.',
      };
    }
    if (inspection.qualityPassed === false) {
      localGuard.recordBlocked?.('blockedImageGate');
      return {
        ok: false,
        status: 400,
        code: inspection.qualityCode || 'IMAGE_LOW_QUALITY',
        error:
          inspection.qualityMessage ||
          'Ảnh bị mờ/lỗi hoặc không đủ độ rõ, vui lòng chụp rõ màn hình hơn để hệ thống hỗ trợ chính xác.',
      };
    }

    const ocrPreprocessed =
      Buffer.isBuffer(singlePass.ocrBuffer) && singlePass.ocrBuffer.length > 0
        ? {
            buffer: singlePass.ocrBuffer,
            darkModeInverted: Boolean(singlePass.darkModeInverted),
            originalWidth: Number(singlePass.originalWidth || inspection.width || 0),
            processedWidth: Number(singlePass.processedWidth || inspection.width || 0),
            engine: singlePass.engine || inspection.engine || 'rust-single-pass',
          }
        : null;

    return {
      ok: true,
      inspection,
      forensics: buildForensicsSummary(inspection),
      strippedBuffer:
        Buffer.isBuffer(singlePass.strippedBuffer) && singlePass.strippedBuffer.length > 0
          ? singlePass.strippedBuffer
          : null,
      ocrPreprocessed,
    };
  }

  function buildLayer1RefusalAnalysis() {
    return {
      risk_level: 1,
      is_off_topic: true,
      suspected_injection: true,
      summary: STANDARD_REFUSAL_MESSAGE,
      reply: STANDARD_REFUSAL_MESSAGE,
      category: 'Nội dung ngoài phạm vi hỗ trợ',
      confidence_score: 100,
      evidence_excerpt: 'Không áp dụng (nội dung ngoài phạm vi hỗ trợ tâm lý học đường).',
      detected_signals: 'Nội dung không thuộc phạm vi hỗ trợ tâm lý và an toàn học đường.',
      legal_psych_impact: 'SafeSchool AI chỉ hỗ trợ các tình huống bắt nạt trực tuyến, áp lực và tâm lý học đường.',
      psychological_first_aid: STANDARD_REFUSAL_MESSAGE,
      actionable_steps: [
        'Nếu bạn đang gặp tình huống bị bắt nạt, đe dọa hoặc áp lực tâm lý trên mạng, hãy mô tả sự việc cụ thể để được hỗ trợ.',
        'Đính kèm ảnh chụp màn hình rõ nét nếu cần xem xét bằng chứng.',
        'Liên hệ Tổ Tư vấn Nhà trường qua mã hồ sơ hoặc Tổng đài 111 khi cần hỗ trợ khẩn cấp.',
      ],
    };
  }

  async function prepareImageForVision(imageBuffer) {
    try {
      const webpBuffer = await sharp(imageBuffer, { failOn: 'none' })
        .rotate()
        .resize({ width: 1280, withoutEnlargement: true })
        .webp({ quality: 80 })
        .toBuffer();
      return {
        buffer: webpBuffer,
        data: webpBuffer.toString('base64'),
        mimeType: 'image/webp',
      };
    } catch {
      try {
        const jpegBuffer = await sharp(imageBuffer, { failOn: 'none' })
          .rotate()
          .resize({ width: 1280, withoutEnlargement: true })
          .jpeg({ quality: 80 })
          .toBuffer();
        return {
          buffer: jpegBuffer,
          data: jpegBuffer.toString('base64'),
          mimeType: 'image/jpeg',
        };
      } catch {
        return {
          buffer: imageBuffer,
          data: imageBuffer.toString('base64'),
          mimeType: 'image/png',
        };
      }
    }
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
    hash.update('\0');
    hash.update(String(imageHash || ''));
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
    ocrPreprocessed = null,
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
    let duplicateOfCaseCode = null;
    let duplicateReason = null;
    let similarityScore = 0;

    const recentReportsPromise = db.findRecentForDeduplication(200);
    const incomingCleanTextNorm = normalizeText(cleanText);
    const incomingNoteNorm = normalizeText(cleanNote);

    if (parsedImage) {
      imageHash = imageInspection?.sha256 || computeSha256(parsedImage.buffer);
      const [dHashResolved, pHashResolved] = await Promise.all([
        imageInspection?.dhash
          ? Promise.resolve(imageInspection.dhash)
          : computeImageDHash(parsedImage.buffer).catch(() => null),
        imageInspection?.phash
          ? Promise.resolve(imageInspection.phash)
          : computeImagePHash(parsedImage.buffer).catch(() => null),
      ]);
      imagePerceptualHash = dHashResolved;
      imagePhash = pHashResolved;
    }

    const recentReports = await recentReportsPromise;

    if (parsedImage) {
      const exactImageReports = imageHash
        ? recentReports.filter((r) => r.imageHash && r.imageHash === imageHash)
        : [];

      if (exactImageReports.length > 0) {
        const reusableOcrReport = exactImageReports.find((r) =>
          ocrService?.enabled ? normalizeText(r.ocrText || '').length >= 20 : true
        );
        if (reusableOcrReport) {
          const candidateOcr = String(reusableOcrReport.ocrText || '').trim();
          const candidateOcrQuality = candidateOcr
            ? computeOcrGarbageRatio(candidateOcr)
            : { garbageRatio: 1, meaningfulLength: 0 };
          const exactFullMatch = exactImageReports.find(
            (r) =>
              (ocrService?.enabled ? normalizeText(r.ocrText || '').length >= 20 : true) &&
              normalizeText(r.textContent || '') === incomingCleanTextNorm &&
              normalizeText(r.studentNote || '') === incomingNoteNorm
          );
          if (exactFullMatch) {
            const exactOcrText = String(exactFullMatch.ocrText || candidateOcr || '').trim();
            const coreText = [cleanText, cleanNote, exactOcrText].filter(Boolean).join('\n').trim();
            const exactTriage = detectHeuristicRiskLevel(coreText);
            const staleRiskUnderclassified =
              exactTriage.safetyFloor &&
              Number(exactTriage.minRiskLevel || exactTriage.riskLevel) >
                Number(exactFullMatch.riskLevel || 1);
            const isFallbackRecord = exactFullMatch.aiEngine === 'LOCAL_FALLBACK';

            if (!staleRiskUnderclassified && !isFallbackRecord) {
              ocrText = exactOcrText;
              ocrMeta = {
                confidence: ocrText ? 85 : 0,
                garbageRatio: candidateOcrQuality.garbageRatio,
                meaningfulLength: candidateOcrQuality.meaningfulLength,
                lowQuality: false,
                durationMs: 0,
                darkModeInverted: false,
                fromCache: true,
              };
              isDuplicate = true;
              duplicateOfCaseCode = exactFullMatch.caseCode || null;
              duplicateReason = 'IMAGE_EXACT';
              similarityScore = 1;

              if (typeof onStage === 'function') {
                onStage(
                  'dedup_hit',
                  'Đã tìm thấy nội dung tương tự — đang hoàn tất kết quả...',
                  95
                );
              }

              return {
                analysis: applySafetyFloor(buildAnalysisFromReport(exactFullMatch), exactTriage),
                ocrText,
                ocrMeta,
                imageHash,
                imagePerceptualHash,
                imagePhash,
                forensics,
                contentHash: computeContentHash(coreText, tokenPepper),
                contentTokens: tokenizeText(coreText, { pepper: tokenPepper }),
                isDuplicate,
                duplicateOfCaseCode,
                duplicateReason,
                similarityScore,
                cached: true,
                usedFallback: false,
                blockedByFirewall: false,
                isOffTopic: false,
                suspectedInjection: false,
                aiEngine: 'DEDUP_CACHE',
                localTriage: exactTriage,
                modelUsed: 'dedup-cache',
              };
            }
          } else if (!ocrService?.enabled) {
            ocrText = candidateOcr;
            ocrMeta.fromCache = true;
          } else if (
            reusableOcrReport.aiEngine !== 'LOCAL_FALLBACK' &&
            candidateOcr &&
            candidateOcrQuality.garbageRatio <= 0.25 &&
            normalizeText(candidateOcr).length >= 20
          ) {
            // Khác ghi chú nhưng cùng ảnh SHA-256 và OCR cache đạt chất lượng -> tái sử dụng OCR với confidence hợp lệ (tránh ép Vision giả ở confidence=0)
            ocrText = candidateOcr;
            ocrMeta = {
              confidence: 85,
              garbageRatio: candidateOcrQuality.garbageRatio,
              meaningfulLength: candidateOcrQuality.meaningfulLength,
              lowQuality: false,
              durationMs: 0,
              darkModeInverted: false,
              fromCache: true,
            };
          }
        }
      }

      if (!ocrMeta.fromCache && ocrService) {
        if (typeof onStage === 'function') {
          onStage('ocr', 'Đang đọc nội dung ảnh chụp màn hình...', 38);
        }
        try {
          const ocrRes = await ocrService.extractText(parsedImage.buffer, {
            preprocessed: ocrPreprocessed,
          });
          ocrText = sanitizeXssText(ocrRes.text || '').trim();
          ocrMeta = {
            confidence: ocrRes.confidence || 0,
            garbageRatio: Number(ocrRes.garbageRatio ?? 0),
            lowQuality: Boolean(ocrRes.lowQuality),
            durationMs: ocrRes.durationMs || 0,
            darkModeInverted: Boolean(ocrRes.darkModeInverted),
            engine: ocrRes.engine || null,
            fromCache: false,
          };
        } catch {
          ocrText = '';
          ocrMeta = {
            ...ocrMeta,
            confidence: 0,
            garbageRatio: 1,
            lowQuality: true,
            fromCache: false,
          };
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
      localGuard.recordBlocked?.('blockedPromptInjection');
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
        duplicateOfCaseCode: null,
        duplicateReason: null,
        similarityScore: 0,
        cached: false,
        usedFallback: false,
        blockedByFirewall: true,
        isOffTopic: true,
        suspectedInjection: true,
        aiEngine: 'LAYER1_GUARD',
        modelUsed: 'prompt-defense-layer1',
      };
    }

    const ocrNormText = normalizeText(ocrText);
    const hasShortOrEmptyOcrWithImage = Boolean(
      parsedImage && ocrService?.enabled && ocrNormText.length < 20
    );
    const needsVisionFallback = Boolean(
      parsedImage &&
        ocrService?.enabled &&
        (ocrText.trim().length < 15 ||
          Number(ocrMeta.confidence || 0) < 75 ||
          Number(ocrMeta.garbageRatio || 0) > 0.3)
    );

    let combinedText = [cleanText, cleanNote, ocrText].filter(Boolean).join('\n').trim();
    let localTriage = detectHeuristicRiskLevel(`${aiInputText}\n${ocrText}`);
    let contentHash = computeContentHash(combinedText, tokenPepper);
    let contentTokens = tokenizeText(combinedText, { pepper: tokenPepper });

    // Tuyệt đối KHÔNG khớp trùng lặp text/cache nếu có ảnh đính kèm nhưng OCR rỗng hoặc < 20 ký tự
    const dupText = hasShortOrEmptyOcrWithImage
      ? null
      : findDuplicateContent({
          combinedText,
          contentHash,
          contentTokens,
          studentNote: cleanNote,
          recentReports,
          pepper: tokenPepper,
        });

    const matchedNoteNorm = dupText ? normalizeText(dupText.matchedReport.studentNote || '') : '';
    const hasDifferentNote = incomingNoteNorm !== matchedNoteNorm;
    const hasDifferentImageWhenShortOcr = Boolean(
      dupText &&
        parsedImage &&
        dupText.matchedReport.imageHash &&
        dupText.matchedReport.imageHash !== imageHash &&
        ocrNormText.length < 20
    );

    const staleDupUnderclassified =
      dupText &&
      localTriage.safetyFloor &&
      Number(localTriage.minRiskLevel || localTriage.riskLevel) >
        Number(dupText.matchedReport.riskLevel || 1);
    const isDupFallbackRecord = Boolean(
      dupText && dupText.matchedReport.aiEngine === 'LOCAL_FALLBACK'
    );

    if (
      dupText &&
      !hasDifferentNote &&
      !hasDifferentImageWhenShortOcr &&
      !staleDupUnderclassified &&
      !isDupFallbackRecord
    ) {
      isDuplicate = true;
      duplicateOfCaseCode = dupText.duplicateOfCaseCode || dupText.matchedReport.caseCode || null;
      duplicateReason = dupText.reason;
      similarityScore = dupText.similarity;

      if (typeof onStage === 'function') {
        onStage('dedup_hit', 'Đã tìm thấy nội dung tương tự — đang hoàn tất kết quả...', 95);
      }

      return {
        analysis: applySafetyFloor(buildAnalysisFromReport(dupText.matchedReport), localTriage),
        ocrText,
        ocrMeta,
        imageHash,
        imagePerceptualHash,
        imagePhash,
        forensics,
        contentHash,
        contentTokens,
        isDuplicate,
        duplicateOfCaseCode,
        duplicateReason,
        similarityScore,
        cached: true,
        usedFallback: false,
        blockedByFirewall: false,
        isOffTopic: false,
        suspectedInjection: false,
        aiEngine: 'DEDUP_CACHE',
        localTriage,
        modelUsed: 'dedup-cache',
      };
    }

    let simMatchedReport = null;
    let simMatchedReason = null;
    let simMatchedSimilarity = 0;

    // Chỉ dùng perceptual IMAGE_SIMILAR khi OCR tắt hẳn (synthetic image test); khi OCR bật, không bao giờ ghép nhầm ảnh chat khác chữ cùng giao diện.
    if (parsedImage && !ocrService?.enabled && !ocrNormText) {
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

    const staleSimUnderclassified =
      simMatchedReport &&
      localTriage.safetyFloor &&
      Number(localTriage.minRiskLevel || localTriage.riskLevel) >
        Number(simMatchedReport.riskLevel || 1);
    const isSimFallbackRecord = Boolean(
      simMatchedReport && simMatchedReport.aiEngine === 'LOCAL_FALLBACK'
    );

    if (simMatchedReport && !staleSimUnderclassified && !isSimFallbackRecord) {
      if (typeof onStage === 'function') {
        onStage(
          'dedup_hit',
          'Đã tìm thấy nội dung tương tự — đang hoàn tất kết quả...',
          95
        );
      }
      return {
        analysis: applySafetyFloor(buildAnalysisFromReport(simMatchedReport), localTriage),
        ocrText,
        ocrMeta,
        imageHash,
        imagePerceptualHash,
        imagePhash,
        forensics,
        contentHash,
        contentTokens,
        isDuplicate: true,
        duplicateOfCaseCode: simMatchedReport.caseCode || null,
        duplicateReason: simMatchedReason,
        similarityScore: simMatchedSimilarity,
        cached: true,
        usedFallback: false,
        blockedByFirewall: false,
        isOffTopic: false,
        suspectedInjection: false,
        aiEngine: 'DEDUP_CACHE',
        localTriage,
        modelUsed: 'dedup-cache',
      };
    }

    const cacheKey = computeAnalyzeCacheKey(aiInputText, ocrText, imageHash);
    const lruHit = hasShortOrEmptyOcrWithImage || needsVisionFallback ? null : getCachedAnalysis(cacheKey);
    if (lruHit) {
      if (typeof onStage === 'function') {
        onStage('cache_hit', 'Đang hoàn tất kết quả hỗ trợ...', 96);
      }
      const guardedHit = guardAiAnalysisOutput(lruHit.analysis);
      const isHitFlagged = Boolean(guardedHit.is_off_topic || guardedHit.suspected_injection);
      const safeHitAnalysis = isHitFlagged
        ? guardedHit
        : applySafetyFloor(guardedHit, localTriage);
      return {
        analysis: safeHitAnalysis,
        ocrText,
        ocrMeta,
        imageHash,
        imagePerceptualHash,
        imagePhash,
        forensics,
        contentHash,
        contentTokens,
        isDuplicate: false,
        duplicateOfCaseCode: null,
        duplicateReason: null,
        similarityScore: 0,
        cached: true,
        usedFallback: false,
        blockedByFirewall: isHitFlagged,
        isOffTopic: Boolean(safeHitAnalysis.is_off_topic),
        suspectedInjection: Boolean(safeHitAnalysis.suspected_injection),
        aiEngine: isHitFlagged ? 'LAYER1_GUARD' : 'CLOUD_GEMINI',
        modelUsed: lruHit.modelUsed,
      };
    }

    // Kiểm tra xem có API key hay runner test không
    if (!apiKeyPool.hasKeys() && !hasCustomAiRunner) {
      if (!allowFallback) {
        const err = new Error('Hệ thống hỗ trợ chưa sẵn sàng.');
        err.code = 'MISSING_API_KEY';
        err.status = 503;
        throw err;
      }
      const fallbackAnalysis = guardAiAnalysisOutput(
        buildFallbackAnalysis({ text: aiInputText, ocrText, triageOverride: localTriage })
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
        duplicateOfCaseCode: null,
        duplicateReason: null,
        similarityScore: 0,
        cached: false,
        usedFallback: true,
        blockedByFirewall: false,
        isOffTopic: false,
        suspectedInjection: false,
        aiEngine: 'LOCAL_FALLBACK',
        localTriage,
        modelUsed: 'local-firstaid-fallback',
      };
    }

    const useVisionFallback =
      needsVisionFallback && typeof aiRunner.analyzeWithVision === 'function';

    if (typeof onStage === 'function') {
      if (useVisionFallback) {
        onStage(
          'ocr_vision',
          'Đang đọc kỹ hơn hình ảnh để hỗ trợ chính xác...',
          56
        );
      } else {
        onStage(
          'scanning',
          'Đang xem xét thông tin và đánh giá mức độ khẩn cấp...',
          62
        );
      }
    }

    try {
      let rawAnalysis;
      if (useVisionFallback) {
        const visionImg = await prepareImageForVision(parsedImage.buffer);
        rawAnalysis = await aiRunner.analyzeWithVision({
          text: aiInputText,
          ocrText,
          image: { data: visionImg.data, mimeType: visionImg.mimeType },
          signal: typeof onPartial === 'function' ? signal : undefined,
          onPartial: typeof onPartial === 'function' ? onPartial : undefined,
        });
        const visionExtracted = sanitizeXssText(rawAnalysis?.extracted_text || '').trim();
        if (visionExtracted) {
          const prevQuality = computeOcrGarbageRatio(ocrText);
          const visionQuality = computeOcrGarbageRatio(visionExtracted);
          const prevHadLowQuality =
            Boolean(ocrMeta.lowQuality) ||
            !ocrText.trim() ||
            prevQuality.garbageRatio > 0.25 ||
            Number(ocrMeta.confidence || 0) < 75;
          const visionIsCleanerOrRicher =
            visionQuality.garbageRatio < prevQuality.garbageRatio ||
            visionQuality.meaningfulLength >= prevQuality.meaningfulLength ||
            visionExtracted.length >= ocrText.length;
          if (
            (prevHadLowQuality && visionQuality.garbageRatio <= 0.45) ||
            visionIsCleanerOrRicher
          ) {
            ocrText = visionExtracted;
            ocrMeta = {
              ...ocrMeta,
              garbageRatio: visionQuality.garbageRatio,
              meaningfulLength: visionQuality.meaningfulLength,
            };
          }
        }
        ocrMeta = {
          ...ocrMeta,
          visionFallbackUsed: true,
          lowQuality: ocrText.trim().length < 15,
          engine: `${ocrMeta.engine || 'local-ocr'}+gemini-vision`,
        };
        if (rawAnalysis && typeof rawAnalysis === 'object' && 'extracted_text' in rawAnalysis) {
          delete rawAnalysis.extracted_text;
        }
        const visionScan = scanPromptInjection({
          text: cleanText,
          studentNote: cleanNote,
          ocrText,
        });
        if (visionScan.blocked) {
          localGuard.recordBlocked?.('blockedPromptInjection');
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
            duplicateOfCaseCode: null,
            duplicateReason: null,
            similarityScore: 0,
            cached: false,
            usedFallback: false,
            blockedByFirewall: true,
            isOffTopic: true,
            suspectedInjection: true,
            aiEngine: 'LAYER1_GUARD',
            modelUsed: 'prompt-defense-layer1',
          };
        }
        combinedText = [cleanText, cleanNote, ocrText].filter(Boolean).join('\n').trim();
        localTriage = detectHeuristicRiskLevel(`${aiInputText}\n${ocrText}`);
        contentHash = computeContentHash(combinedText, tokenPepper);
        contentTokens = tokenizeText(combinedText, { pepper: tokenPepper });
      } else if (typeof aiRunner.analyzeStream === 'function' && typeof onPartial === 'function') {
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
      const rawGuarded = guardAiAnalysisOutput(rawAnalysis);
      const isFlagged = Boolean(rawGuarded.is_off_topic || rawGuarded.suspected_injection);
      const analysis = isFlagged ? rawGuarded : applySafetyFloor(rawGuarded, localTriage);
      const canStoreCache = !isFlagged && !(parsedImage && ocrService?.enabled && normalizeText(ocrText).length < 20);
      if (isFlagged) {
        localGuard.recordBlocked?.('blockedPromptInjection');
      } else if (canStoreCache) {
        const finalCacheKey = computeAnalyzeCacheKey(aiInputText, ocrText, imageHash);
        setCachedAnalysis(finalCacheKey, analysis, modelUsed);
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
        duplicateOfCaseCode: null,
        duplicateReason: null,
        similarityScore: 0,
        cached: false,
        usedFallback: false,
        blockedByFirewall: isFlagged,
        isOffTopic: Boolean(analysis.is_off_topic),
        suspectedInjection: Boolean(analysis.suspected_injection),
        aiEngine: isFlagged ? 'LAYER1_GUARD' : 'CLOUD_GEMINI',
        localTriage,
        modelUsed,
      };
    } catch (error) {
      if (!allowFallback) {
        throw error;
      }
      const fallbackAnalysis = guardAiAnalysisOutput(
        buildFallbackAnalysis({ text: aiInputText, ocrText, triageOverride: localTriage })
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
        duplicateOfCaseCode: null,
        duplicateReason: null,
        similarityScore: 0,
        cached: false,
        usedFallback: true,
        blockedByFirewall: false,
        isOffTopic: false,
        suspectedInjection: false,
        aiEngine: 'LOCAL_FALLBACK',
        localTriage,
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
          workerSrc: ["'self'"],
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
        error: 'Yêu cầu không được phép.',
      });
    }
    return cors({
      origin: (reqOrigin, cb) => cb(null, !reqOrigin || isOriginAuthorized(reqOrigin, req)),
      credentials: true,
      methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
    })(req, res, next);
  });

  // Endpoint keep-alive siêu nhẹ (< 5ms, 0 DB, 0 AI) chống ngủ đông Render — đặt trước compression/body-parser
  app.get('/healthz', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      status: 'ok',
      uptime: Math.floor(process.uptime()),
      nativeCore: Boolean(nativeCore.isNativeLoaded?.()),
      ocrReady: Boolean(ocrService?.isReady?.() ?? ocrService?.enabled),
    });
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

  // Zero-Log & Strict Privacy Headers trên toàn bộ phân hệ Học sinh (no-store, no-referrer, 0 cookie)
  app.use(['/api/student', '/api/reports', '/api/tickets', '/api/analyze', '/api/chat'], (_req, res, next) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'geolocation=(), camera=(), microphone=()');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.removeHeader('Set-Cookie');
    next();
  });

  // Static & Vendor routes (Cache-Control tối ưu SW + CDN)

  app.get('/vendor/chart.umd.min.js', (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    res.sendFile(path.join(__dirname, 'node_modules', 'chart.js', 'dist', 'chart.umd.min.js'));
  });
  app.get('/vendor/lucide.min.js', (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    res.sendFile(path.join(__dirname, 'node_modules', 'lucide', 'dist', 'umd', 'lucide.min.js'));
  });

  app.use(
    express.static(path.join(__dirname, 'public'), {
      setHeaders: (res, filePath) => {
        const lowerPath = String(filePath || '').toLowerCase();
        if (lowerPath.endsWith('sw.js')) {
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          res.setHeader('Service-Worker-Allowed', '/');
        } else if (lowerPath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-cache');
        } else {
          res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
        }
      },
    })
  );

  // ==================== HEALTH & CONFIG ====================
  function getSafeGuardMeta() {
    const stats = typeof localGuard.getStats === 'function' ? localGuard.getStats() : {};
    return {
      enabled: true,
      windowMs: Number(stats.windowMs || process.env.GUARD_WINDOW_MS || 10 * 60 * 1000),
      reportMaxReq: Number(stats.reportMax || process.env.GUARD_REPORT_MAX_REQ || 25),
      chatMaxReq: Number(stats.chatMax || process.env.GUARD_CHAT_MAX_REQ || 40),
      blockedSpam: Number(stats.blockedSpam || 0),
      blockedGibberish: Number(stats.blockedGibberish || 0),
      blockedPromptInjection: Number(stats.blockedPromptInjection || 0),
      blockedImageGate: Number(stats.blockedImageGate || 0),
      blockedBruteForce: Number(stats.blockedBruteForce || 0),
      blockedTotal: Number(stats.blockedTotal || 0),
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
      localGuard.recordBlocked?.('blockedPromptInjection');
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
    let strippedBuffer = null;
    let ocrPreprocessed = null;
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
      const imgCheck = await inspectAndPrepareUpload(parsedImage, MAX_IMAGE_BYTES);
      if (!imgCheck.ok) {
        return {
          status: imgCheck.status,
          code: imgCheck.code,
          error: imgCheck.error,
        };
      }
      imageInspection = imgCheck.inspection;
      forensics = imgCheck.forensics;
      strippedBuffer = imgCheck.strippedBuffer || null;
      ocrPreprocessed = imgCheck.ocrPreprocessed || null;
    }

    return {
      ok: true,
      text,
      parsedImage,
      imageInspection,
      forensics,
      strippedBuffer,
      ocrPreprocessed,
      layer1Blocked: false,
    };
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
        aiEngine: 'LAYER1_GUARD',
        modelUsed: 'prompt-defense-layer1',
        ocrText: '',
        ocrMeta: { confidence: 0, durationMs: 0, darkModeInverted: false, fromCache: false },
        forensics: checked.forensics,
        deduplication: {
          isDuplicate: false,
          duplicateOfCaseCode: null,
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
        ocrPreprocessed: checked.ocrPreprocessed,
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
        aiEngine: result.aiEngine || 'CLOUD_GEMINI',
        modelUsed: result.modelUsed,
        ocrText: result.ocrText,
        ocrMeta: result.ocrMeta,
        forensics: result.forensics,
        deduplication: {
          isDuplicate: result.isDuplicate,
          duplicateOfCaseCode: result.duplicateOfCaseCode || null,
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
          duplicateOfCaseCode: null,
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
      label: 'Đang kiểm tra thông tin và chuẩn bị hỗ trợ...',
      percent: 18,
      elapsedMs: elapsed(),
    });

    try {
      let sentFirstAidStage = false;
      const result = await runAnalysisPipeline({
        text: checked.text,
        parsedImage: checked.parsedImage,
        imageInspection: checked.imageInspection,
        ocrPreprocessed: checked.ocrPreprocessed,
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
        aiEngine: result.aiEngine || 'CLOUD_GEMINI',
        modelUsed: result.modelUsed,
        ocrText: result.ocrText,
        ocrMeta: result.ocrMeta,
        forensics: result.forensics,
        deduplication: {
          isDuplicate: result.isDuplicate,
          duplicateOfCaseCode: result.duplicateOfCaseCode || null,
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
  async function stripEvidenceImageMetadata(
    parsedImage,
    fallbackDataUrl = '',
    preStrippedBuffer = null
  ) {
    const src =
      parsedImage && Buffer.isBuffer(parsedImage.buffer) && parsedImage.buffer.length > 0
        ? parsedImage
        : typeof fallbackDataUrl === 'string' && fallbackDataUrl
          ? parseImageDataUrl(fallbackDataUrl)
          : null;
    if (!src) return null;
    const targetFmt = resolveTargetImageFormat(src.mimeType);
    const outMime =
      targetFmt === 'png' ? 'image/png' : targetFmt === 'webp' ? 'image/webp' : 'image/jpeg';
    const strippedBuf =
      Buffer.isBuffer(preStrippedBuffer) && preStrippedBuffer.length > 0
        ? preStrippedBuffer
        : await nativeCore.stripImageMetadata(src.buffer, targetFmt);
    return `data:${outMime};base64,${strippedBuf.toString('base64')}`;
  }

  async function safeAuditLog(entry) {
    try {
      await db.appendAuditLog(entry);
    } catch {
      // Non-blocking audit fallback
    }
  }

  async function persistReportAndBroadcast({
    gradeLevel,
    textContent,
    studentNote,
    parsedImage,
    evidenceImage,
    strippedBuffer = null,
    pin,
    pipelineResult,
  }) {
    const tokenId = generateCryptographicToken();
    const tokenHash = computeTokenHash(tokenId, tokenPepper);
    const [cleanEvidenceImage, pinHash] = await Promise.all([
      stripEvidenceImageMetadata(parsedImage, evidenceImage, strippedBuffer),
      pin ? hashPin(pin) : Promise.resolve(null),
    ]);

    const report = await db.createReport({
      tokenHash,
      pinHash,
      hasPin: Boolean(pinHash),
      gradeLevel,
      textContent,
      ocrText: pipelineResult.ocrText || '',
      studentNote,
      evidenceImage: cleanEvidenceImage,
      imageHash: pipelineResult.imageHash,
      imagePerceptualHash: pipelineResult.imagePerceptualHash,
      imagePhash: pipelineResult.imagePhash || null,
      authenticityScore: pipelineResult.forensics?.authenticityScore ?? 100,
      suspectedAiOrEdited: Boolean(pipelineResult.forensics?.suspectedAiOrEdited),
      forensicsReasons: pipelineResult.forensics?.reasons || [],
      contentHash: pipelineResult.contentHash,
      contentTokens: pipelineResult.contentTokens,
      isDuplicate: pipelineResult.isDuplicate,
      duplicateOfCaseCode: pipelineResult.duplicateOfCaseCode || null,
      duplicateReason: pipelineResult.duplicateReason,
      riskLevel: pipelineResult.analysis.risk_level,
      category: pipelineResult.analysis.category,
      confidenceScore: pipelineResult.analysis.confidence_score,
      aiEngine:
        pipelineResult.aiEngine ||
        (pipelineResult.usedFallback ? 'LOCAL_FALLBACK' : 'CLOUD_GEMINI'),
      evidenceExcerpt: pipelineResult.analysis.evidence_excerpt,
      detectedSignals: pipelineResult.analysis.detected_signals,
      legalPsychImpact: pipelineResult.analysis.legal_psych_impact,
      psychologicalFirstAid: pipelineResult.analysis.psychological_first_aid,
      actionableSteps: pipelineResult.analysis.actionable_steps,
    });

    if (report.riskLevel === 3) {
      broadcastCounselorEvent('urgent_report', {
        caseCode: report.caseCode,
        riskLevel: report.riskLevel,
        category: report.category,
        excerpt: report.evidenceExcerpt,
        authenticityScore: report.authenticityScore,
        suspectedAiOrEdited: report.suspectedAiOrEdited,
        aiEngine: report.aiEngine,
        createdAt: report.createdAt,
      });
      enqueueBackgroundTask(() =>
        alertDispatcher.dispatchLevel3Alert({
          caseCode: report.caseCode,
          createdAt: report.createdAt,
        })
      );
    } else {
      broadcastCounselorEvent('new_report', {
        caseCode: report.caseCode,
        riskLevel: report.riskLevel,
        category: report.category,
        authenticityScore: report.authenticityScore,
        suspectedAiOrEdited: report.suspectedAiOrEdited,
        aiEngine: report.aiEngine,
        createdAt: report.createdAt,
      });
    }

    return { report, tokenId };
  }

  const ONE_TIME_TOKEN_WARNING =
    'Hệ thống không lưu mã gốc để bảo vệ bạn, hãy cất giữ cẩn thận. Mã này chỉ hiển thị DUY NHẤT 1 LẦN.';

  function buildCreatedReportResponse(report, tokenId) {
    return {
      tokenId,
      caseCode: report.caseCode,
      hasPin: Boolean(report.hasPin),
      gradeLevel: report.gradeLevel,
      riskLevel: report.riskLevel,
      urgentAlert: report.urgentAlert,
      category: report.category,
      status: report.status,
      isDuplicate: Boolean(report.isDuplicate),
      duplicateOfCaseCode: report.duplicateOfCaseCode || null,
      ocrText: report.ocrText || '',
      authenticityScore: report.authenticityScore ?? 100,
      suspectedAiOrEdited: Boolean(report.suspectedAiOrEdited),
      forensicsReasons: Array.isArray(report.forensicsReasons) ? report.forensicsReasons : [],
      createdAt: report.createdAt,
    };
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

    const { grade_level, text, student_note, imageDataUrl, pin } = parsed.data;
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
      localGuard.recordBlocked?.('blockedPromptInjection');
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
    let strippedBuffer = null;
    let ocrPreprocessed = null;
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
      const imgCheck = await inspectAndPrepareUpload(parsedImage, MAX_STORED_IMAGE_BYTES);
      if (!imgCheck.ok) {
        return {
          status: imgCheck.status,
          code: imgCheck.code,
          error: imgCheck.error,
        };
      }
      imageInspection = imgCheck.inspection;
      forensics = imgCheck.forensics;
      strippedBuffer = imgCheck.strippedBuffer || null;
      ocrPreprocessed = imgCheck.ocrPreprocessed || null;
    }

    return {
      ok: true,
      grade_level,
      cleanText,
      cleanNote,
      pin: pin || null,
      parsedImage,
      imageInspection,
      forensics,
      strippedBuffer,
      ocrPreprocessed,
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
        ocrPreprocessed: checked.ocrPreprocessed,
        allowFallback: true,
      });

      if (pipelineResult.blockedByFirewall) {
        localGuard.recordBlocked?.('blockedPromptInjection');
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

      const { report, tokenId } = await persistReportAndBroadcast({
        gradeLevel: checked.grade_level,
        textContent: checked.cleanText,
        studentNote: checked.cleanNote,
        parsedImage: checked.parsedImage,
        strippedBuffer: checked.strippedBuffer,
        pin: checked.pin,
        pipelineResult,
      });

      return res.status(201).json({
        ok: true,
        latencyMs: Date.now() - startedAt,
        cached: pipelineResult.cached,
        usedFallback: pipelineResult.usedFallback,
        aiEngine:
          pipelineResult.aiEngine ||
          (pipelineResult.usedFallback ? 'LOCAL_FALLBACK' : 'CLOUD_GEMINI'),
        modelUsed: pipelineResult.modelUsed,
        ocrText: pipelineResult.ocrText,
        ocrMeta: pipelineResult.ocrMeta,
        forensics: pipelineResult.forensics,
        deduplication: {
          isDuplicate: pipelineResult.isDuplicate,
          duplicateOfCaseCode: pipelineResult.duplicateOfCaseCode || null,
          reason: pipelineResult.duplicateReason,
          similarity: pipelineResult.similarityScore,
        },
        analysis: pipelineResult.analysis,
        oneTimeWarning: ONE_TIME_TOKEN_WARNING,
        report: buildCreatedReportResponse(report, tokenId),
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
      label: 'Đang kiểm tra hình ảnh và nội dung...',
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
        ocrPreprocessed: checked.ocrPreprocessed,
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
              label: 'Đang hoàn tất lời khuyên và cấp mã hồ sơ...',
              percent: 86,
              elapsedMs: elapsed(),
            });
          }
          sendSseEvent(res, 'partial', { fields, elapsedMs: elapsed() });
        },
      });

      if (abortController.signal.aborted) return res.end();

      if (pipelineResult.blockedByFirewall) {
        localGuard.recordBlocked?.('blockedPromptInjection');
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

      const { report, tokenId } = await persistReportAndBroadcast({
        gradeLevel: checked.grade_level,
        textContent: checked.cleanText,
        studentNote: checked.cleanNote,
        parsedImage: checked.parsedImage,
        strippedBuffer: checked.strippedBuffer,
        pin: checked.pin,
        pipelineResult,
      });

      sendSseEvent(res, 'stage', {
        step: 'done',
        label: 'Hoàn tất xem xét & đã cấp mã hồ sơ ẩn danh (chỉ hiện 1 lần)',
        percent: 100,
        elapsedMs: elapsed(),
      });
      sendSseEvent(res, 'done', {
        ok: true,
        latencyMs: elapsed(),
        cached: pipelineResult.cached,
        usedFallback: pipelineResult.usedFallback,
        aiEngine:
          pipelineResult.aiEngine ||
          (pipelineResult.usedFallback ? 'LOCAL_FALLBACK' : 'CLOUD_GEMINI'),
        modelUsed: pipelineResult.modelUsed,
        ocrText: pipelineResult.ocrText,
        ocrMeta: pipelineResult.ocrMeta,
        forensics: pipelineResult.forensics,
        deduplication: {
          isDuplicate: pipelineResult.isDuplicate,
          duplicateOfCaseCode: pipelineResult.duplicateOfCaseCode || null,
          reason: pipelineResult.duplicateReason,
          similarity: pipelineResult.similarityScore,
        },
        analysis: pipelineResult.analysis,
        oneTimeWarning: ONE_TIME_TOKEN_WARNING,
        report: buildCreatedReportResponse(report, tokenId),
      });
      return res.end();
    } catch (error) {
      if (abortController.signal.aborted) return res.end();
      sendSseEvent(res, 'error', {
        ok: false,
        status: 500,
        code: 'SUBMIT_ERROR',
        error: 'Hệ thống đang bận, bạn vui lòng thử lại sau ít giây nhé.',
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

    const { grade_level, reported_text, ocr_text, student_note, evidence_image, pin, hp_website, analysis } =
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
      localGuard.recordBlocked?.('blockedPromptInjection');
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
    let strippedBuffer = null;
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
      const imgCheck = await inspectAndPrepareUpload(parsedImage, MAX_STORED_IMAGE_BYTES);
      if (!imgCheck.ok) {
        return res.status(imgCheck.status).json({
          ok: false,
          code: imgCheck.code,
          error: imgCheck.error,
        });
      }
      imageInspection = imgCheck.inspection;
      forensics = imgCheck.forensics;
      strippedBuffer = imgCheck.strippedBuffer || null;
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
      const contentHash = computeContentHash(combined, tokenPepper);
      const contentTokens = tokenizeText(combined, { pepper: tokenPepper });
      const ticketLocalTriage = detectHeuristicRiskLevel(combined);
      const rawGuardedTicket = guardAiAnalysisOutput({
        ...analysis,
        evidence_excerpt: sanitizeXssText(analysis.evidence_excerpt || ''),
        detected_signals: sanitizeXssText(analysis.detected_signals || ''),
        legal_psych_impact: sanitizeXssText(analysis.legal_psych_impact || ''),
        psychological_first_aid: sanitizeXssText(analysis.psychological_first_aid || ''),
        actionable_steps: Array.isArray(analysis.actionable_steps)
          ? analysis.actionable_steps.map((s) => sanitizeXssText(s))
          : [],
      });
      const guardedAnalysis = applySafetyFloor(rawGuardedTicket, ticketLocalTriage);

      const { report, tokenId } = await persistReportAndBroadcast({
        gradeLevel: grade_level,
        textContent: cleanReported,
        studentNote: cleanNote,
        parsedImage,
        strippedBuffer,
        pin: pin || null,
        pipelineResult: {
          ocrText: cleanOcr,
          imageHash,
          imagePerceptualHash,
          imagePhash,
          forensics,
          contentHash,
          contentTokens,
          isDuplicate: false,
          duplicateOfCaseCode: null,
          duplicateReason: null,
          aiEngine: 'CLOUD_GEMINI',
          analysis: guardedAnalysis,
        },
      });

      const createdSummary = buildCreatedReportResponse(report, tokenId);
      return res.status(201).json({
        ok: true,
        oneTimeWarning: ONE_TIME_TOKEN_WARNING,
        forensics,
        report: createdSummary,
        ticket: createdSummary,
      });
    } catch (err) {
      return next(err);
    }
  });

  const LOOKUP_FAILURE_DELAY_MS = 120;
  function waitMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function resolveStudentAccess(req, rawToken, rawPin = '', { includeMessages = true } = {}) {
    const limitStatus = lookupLimiter.checkLimit(req);
    if (!limitStatus.allowed) {
      localGuard.recordBlocked?.('blockedBruteForce');
      return {
        ok: false,
        status: 429,
        retryAfterSeconds: limitStatus.retryAfterSeconds,
        code: 'RATE_LIMITED',
        error: `Bạn đã tra cứu sai quá nhiều lần. Vui lòng thử lại sau ${Math.ceil(
          limitStatus.retryAfterSeconds / 60
        )} phút.`,
      };
    }

    const tokenId = canonicalizeToken(rawToken);
    if (!tokenId || !TOKEN_ID_REGEX.test(tokenId)) {
      lookupLimiter.recordFailure(req);
      await waitMs(LOOKUP_FAILURE_DELAY_MS);
      return {
        ok: false,
        status: 400,
        code: 'INVALID_TOKEN_ID',
        error: 'Mã hồ sơ không đúng định dạng (ví dụ: SS-XXXX-XXXX-XXXX-XXXX-XXXX).',
      };
    }

    const tokenHash = computeTokenHash(tokenId, tokenPepper);
    if (!tokenHash) {
      lookupLimiter.recordFailure(req);
      await waitMs(LOOKUP_FAILURE_DELAY_MS);
      return {
        ok: false,
        status: 400,
        code: 'INVALID_TOKEN_ID',
        error: 'Mã hồ sơ không hợp lệ.',
      };
    }

    const found = await db.getReportByTokenHash(tokenHash, { includeMessages });
    if (!found || !found.report) {
      lookupLimiter.recordFailure(req);
      await waitMs(LOOKUP_FAILURE_DELAY_MS);
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        error: 'Mã hồ sơ không tồn tại hoặc đã được xóa để bảo vệ quyền riêng tư.',
      };
    }

    if (found.report.hasPin) {
      const pinCandidate = String(rawPin || '').trim();
      if (!pinCandidate) {
        await waitMs(LOOKUP_FAILURE_DELAY_MS);
        return {
          ok: false,
          status: 401,
          code: 'PIN_REQUIRED',
          requiresPin: true,
          error: 'Hồ sơ này được bảo vệ bằng mã bảo mật. Vui lòng nhập mã để xem chi tiết.',
        };
      }
      const pinOk = await verifyPin(pinCandidate, found.pinHash);
      if (!pinOk) {
        lookupLimiter.recordFailure(req);
        await waitMs(LOOKUP_FAILURE_DELAY_MS);
        return {
          ok: false,
          status: 401,
          code: 'INVALID_PIN',
          requiresPin: true,
          error: 'Mã bảo mật không chính xác.',
        };
      }
    }

    lookupLimiter.resetLimit(req);
    return {
      ok: true,
      tokenId,
      report: found.report,
      messages: found.messages || [],
    };
  }

  function sendStudentAccessError(res, access) {
    if (access.retryAfterSeconds) {
      res.setHeader('Retry-After', String(access.retryAfterSeconds));
    }
    return res.status(access.status).json({
      ok: false,
      code: access.code,
      requiresPin: Boolean(access.requiresPin),
      retryAfterSeconds: access.retryAfterSeconds,
      error: access.error,
    });
  }

  app.post('/api/student/lookup', async (req, res, next) => {
    const parsed = StudentLookupSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: parsed.error.issues[0]?.message || 'Thông tin tra cứu không hợp lệ.',
      });
    }
    try {
      const access = await resolveStudentAccess(req, parsed.data.tokenId, parsed.data.pin || '');
      if (!access.ok) {
        return sendStudentAccessError(res, access);
      }
      const safeReport = sanitizeReportForStudent(access.report);
      return res.json({
        ok: true,
        report: safeReport,
        ticket: safeReport,
        messages: access.messages,
      });
    } catch (err) {
      return next(err);
    }
  });

  async function handleGetReportByToken(req, res, next) {
    const rawToken = req.params.tokenId || req.params.code || '';
    const rawPin = req.get('x-lookup-pin') || (typeof req.query?.pin === 'string' ? req.query.pin : '');
    try {
      const access = await resolveStudentAccess(req, rawToken, rawPin);
      if (!access.ok) {
        return sendStudentAccessError(res, access);
      }
      const safeReport = sanitizeReportForStudent(access.report);
      return res.json({
        ok: true,
        report: safeReport,
        ticket: safeReport,
        messages: access.messages,
      });
    } catch (err) {
      return next(err);
    }
  }

  app.get('/api/reports/:tokenId', handleGetReportByToken);
  app.get('/api/tickets/:code', handleGetReportByToken);

  async function processStudentMessageRequest({
    req,
    res,
    next,
    rawToken,
    rawPin,
    content,
    askAi,
    hpWebsite,
  }) {
    if (String(hpWebsite || '').trim()) {
      return res.status(400).json({ ok: false, code: 'BOT_DETECTED', error: 'Yêu cầu không hợp lệ.' });
    }

    const cleanContent = sanitizeXssText(content).trim();
    if (!cleanContent) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: 'Nội dung tin nhắn không hợp lệ.',
      });
    }

    const layer1Scan = scanPromptInjection({ message: cleanContent });
    if (layer1Scan.blocked) {
      localGuard.recordBlocked?.('blockedPromptInjection');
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
      const access = await resolveStudentAccess(req, rawToken, rawPin, { includeMessages: true });
      if (!access.ok) {
        return sendStudentAccessError(res, access);
      }

      if (access.report.isChatLocked) {
        return res.status(403).json({
          ok: false,
          code: 'CASE_CHAT_LOCKED',
          error:
            access.report.lockedReason ||
            'Kênh trao đổi của hồ sơ này đã được Tổ tư vấn tạm khóa.',
        });
      }

      const caseCode = access.report.caseCode;
      const added = await db.addMessage(caseCode, 'STUDENT', cleanContent);
      if (!added) {
        return res.status(404).json({
          ok: false,
          code: 'NOT_FOUND',
          error: 'Không tìm thấy hồ sơ với mã này.',
        });
      }

      let aiMessage = null;
      if (askAi) {
        let aiReply = buildInstantChatFirstAid(cleanContent);
        if (apiKeyPool.hasKeys() || hasCustomAiRunner) {
          try {
            const ticketCtx = await db.getReportByCaseCode(caseCode, { includeMessages: true });
            const history = [];
            if (ticketCtx?.report) {
              const summaryParts = [
                `Hồ sơ ${ticketCtx.report.caseCode} (Mức ${ticketCtx.report.riskLevel} - ${ticketCtx.report.category})`,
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
        const addedAi = await db.addMessage(caseCode, 'AI', aiReply);
        aiMessage = addedAi?.message || null;
      }

      broadcastCounselorEvent('student_message', {
        caseCode,
        status: added.status,
        updatedAt: added.updatedAt,
      });

      return res.status(201).json({
        ok: true,
        caseCode,
        message: added.message,
        aiMessage,
        status: added.status,
        updatedAt: added.updatedAt,
      });
    } catch (err) {
      return next(err);
    }
  }

  app.post('/api/student/messages', async (req, res, next) => {
    const parsed = StudentMessageSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: parsed.error.issues[0]?.message || 'Nội dung tin nhắn không hợp lệ.',
      });
    }
    return processStudentMessageRequest({
      req,
      res,
      next,
      rawToken: parsed.data.tokenId,
      rawPin: parsed.data.pin || '',
      content: parsed.data.content,
      askAi: parsed.data.askAi,
      hpWebsite: parsed.data.hp_website,
    });
  });

  async function handleStudentPostMessage(req, res, next) {
    const parsed = MessageInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: parsed.error.issues[0]?.message || 'Nội dung tin nhắn không hợp lệ.',
      });
    }
    const rawPin =
      req.get('x-lookup-pin') || (typeof req.body?.pin === 'string' ? req.body.pin : '');
    return processStudentMessageRequest({
      req,
      res,
      next,
      rawToken: req.params.tokenId || req.params.code || '',
      rawPin,
      content: parsed.data.content,
      askAi: parsed.data.askAi,
      hpWebsite: parsed.data.hp_website,
    });
  }

  app.post('/api/reports/:tokenId/messages', handleStudentPostMessage);
  app.post('/api/tickets/:code/messages', handleStudentPostMessage);

  // Mở lại ca khi học sinh cần hỗ trợ thêm (RESOLVED -> IN_PROGRESS)
  app.post('/api/student/reopen', async (req, res, next) => {
    const parsed = StudentReopenSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: parsed.error.issues[0]?.message || 'Thông tin mở lại hồ sơ không hợp lệ.',
      });
    }
    if (String(parsed.data.hp_website || '').trim()) {
      return res.status(400).json({ ok: false, code: 'BOT_DETECTED', error: 'Yêu cầu không hợp lệ.' });
    }

    const cleanContent = sanitizeXssText(parsed.data.content).trim();
    if (!cleanContent) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: 'Vui lòng nhập nội dung cần hỗ trợ thêm.',
      });
    }

    const layer1Scan = scanPromptInjection({ message: cleanContent });
    if (layer1Scan.blocked) {
      localGuard.recordBlocked?.('blockedPromptInjection');
      return res.status(400).json({
        ok: false,
        code: 'PROMPT_INJECTION_BLOCKED',
        is_off_topic: true,
        suspected_injection: true,
        error: STANDARD_REFUSAL_MESSAGE,
      });
    }

    const guardRes = localGuard.evaluate({
      req,
      kind: 'message',
      text: cleanContent,
      hpValue: parsed.data.hp_website,
      allowShortReply: true,
    });
    if (!guardRes.allowed) {
      return sendGuardRejection(res, guardRes);
    }

    try {
      const access = await resolveStudentAccess(req, parsed.data.tokenId, parsed.data.pin || '');
      if (!access.ok) {
        return sendStudentAccessError(res, access);
      }
      if (access.report.isChatLocked) {
        return res.status(403).json({
          ok: false,
          code: 'CASE_CHAT_LOCKED',
          error:
            access.report.lockedReason ||
            'Kênh trao đổi của hồ sơ này đã được Tổ tư vấn tạm khóa.',
        });
      }

      const caseCode = access.report.caseCode;
      const result = await db.reopenCaseByStudent(caseCode, {
        content: cleanContent,
        reason: 'Học sinh cần hỗ trợ thêm (Reopen Case)',
      });
      if (!result) {
        return res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Không tìm thấy hồ sơ.' });
      }

      await safeAuditLog({
        actorRole: 'STUDENT',
        actorUsername: 'STUDENT_ANON',
        action: 'STUDENT_REOPEN_CASE',
        targetCaseCode: caseCode,
      });
      broadcastCounselorEvent('case_reopened', {
        caseCode,
        status: result.report.status,
        updatedAt: result.report.updatedAt,
      });
      broadcastCounselorEvent('student_message', {
        caseCode,
        status: result.report.status,
        updatedAt: result.report.updatedAt,
      });

      return res.json({
        ok: true,
        report: sanitizeReportForStudent(result.report),
        message: result.message,
      });
    } catch (err) {
      if (err.status) {
        return res.status(err.status).json({ ok: false, code: err.code || 'ERROR', error: err.message });
      }
      return next(err);
    }
  });

  // Học sinh gửi đánh giá chất lượng tư vấn -> Token Shredding + Sealed Evidence Vault
  app.post('/api/student/feedback', async (req, res, next) => {
    const parsed = StudentFeedbackSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: parsed.error.issues[0]?.message || 'Dữ liệu đánh giá không hợp lệ.',
      });
    }
    if (String(parsed.data.hp_website || '').trim()) {
      return res.status(400).json({ ok: false, code: 'BOT_DETECTED', error: 'Yêu cầu không hợp lệ.' });
    }

    const cleanComment = sanitizeXssText(parsed.data.comment || '').trim();
    if (cleanComment) {
      const inj = scanPromptInjection({ text: cleanComment });
      if (inj.blocked) {
        localGuard.recordBlocked?.('blockedPromptInjection');
        return res.status(400).json({
          ok: false,
          code: 'PROMPT_INJECTION_BLOCKED',
          error: STANDARD_REFUSAL_MESSAGE,
        });
      }
      const guardRes = localGuard.evaluate({
        req,
        kind: 'message',
        text: cleanComment,
        hpValue: parsed.data.hp_website,
        allowShortReply: true,
      });
      if (!guardRes.allowed) {
        return sendGuardRejection(res, guardRes);
      }
    } else {
      const rateCheck = localGuard.checkRateLimitOnly(req, 'message');
      if (!rateCheck.allowed) {
        return sendGuardRejection(res, rateCheck);
      }
    }

    try {
      const access = await resolveStudentAccess(req, parsed.data.tokenId, parsed.data.pin || '');
      if (!access.ok) {
        return sendStudentAccessError(res, access);
      }

      const caseCode = access.report.caseCode;
      const rating = Number(parsed.data.rating);
      const criteria = parsed.data.criteria || {
        speed: rating,
        empathy: rating,
        helpfulness: rating,
      };

      const result = await db.submitStudentFeedback(caseCode, {
        rating,
        criteria,
        comment: cleanComment,
        tokenPepper,
      });
      if (!result) {
        return res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Không tìm thấy hồ sơ.' });
      }

      await safeAuditLog({
        actorRole: 'STUDENT',
        actorUsername: 'STUDENT_ANON',
        action: 'STUDENT_RATED_SEAL',
        targetCaseCode: caseCode,
        metadata: { rating, sealedReason: 'STUDENT_RATED_AND_CLOSED' },
      });
      broadcastCounselorEvent('case_sealed', {
        caseCode,
        status: 'SEALED_ARCHIVE',
        sealedReason: 'STUDENT_RATED_AND_CLOSED',
      });

      return res.status(201).json({
        ok: true,
        sealed: true,
        tokenShredded: true,
        caseCode,
        feedback: result.feedback,
        message:
          'Cảm ơn bạn đã gửi đánh giá! Đoạn chat và mã hồ sơ đã được hủy vĩnh viễn khỏi trang tra cứu và niêm phong an toàn.',
      });
    } catch (err) {
      if (err.status) {
        return res.status(err.status).json({ ok: false, code: err.code || 'ERROR', error: err.message });
      }
      return next(err);
    }
  });

  // Học sinh chủ động xóa báo cáo -> Cryptographic Token Shredding + Sealed Evidence Vault
  app.post('/api/student/delete', async (req, res, next) => {
    const parsed = StudentDeleteSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: parsed.error.issues[0]?.message || 'Yêu cầu xóa báo cáo không hợp lệ.',
      });
    }
    if (String(parsed.data.hp_website || '').trim()) {
      return res.status(400).json({ ok: false, code: 'BOT_DETECTED', error: 'Yêu cầu không hợp lệ.' });
    }

    try {
      const access = await resolveStudentAccess(req, parsed.data.tokenId, parsed.data.pin || '');
      if (!access.ok) {
        return sendStudentAccessError(res, access);
      }

      const caseCode = access.report.caseCode;
      const cleanReason = sanitizeXssText(parsed.data.reason || '').trim();
      const sealed = await db.sealAndShredCase(caseCode, {
        sealedReason: 'STUDENT_DELETED',
        nextStatus: 'DELETED',
        actor: 'STUDENT',
        reason: cleanReason || 'Học sinh chủ động xóa báo cáo và hủy mã hồ sơ',
        tokenPepper,
      });
      if (!sealed) {
        return res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Không tìm thấy hồ sơ.' });
      }

      await safeAuditLog({
        actorRole: 'STUDENT',
        actorUsername: 'STUDENT_ANON',
        action: 'STUDENT_DELETED_SEAL',
        targetCaseCode: caseCode,
        metadata: { sealedReason: 'STUDENT_DELETED' },
      });
      broadcastCounselorEvent('case_sealed', {
        caseCode,
        status: 'DELETED',
        sealedReason: 'STUDENT_DELETED',
      });

      return res.json({
        ok: true,
        deleted: true,
        sealed: true,
        tokenShredded: true,
        caseCode,
        message:
          'Báo cáo đã được xóa khỏi trang tra cứu, mã hồ sơ đã được hủy vĩnh viễn và bằng chứng được niêm phong an toàn.',
      });
    } catch (err) {
      if (err.status) {
        return res.status(err.status).json({ ok: false, code: err.code || 'ERROR', error: err.message });
      }
      return next(err);
    }
  });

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
      localGuard.recordBlocked?.('blockedPromptInjection');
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
      if (isGuarded) localGuard.recordBlocked?.('blockedPromptInjection');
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
        localGuard.recordBlocked?.('blockedPromptInjection');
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
      localGuard.recordBlocked?.('blockedBruteForce');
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
        await safeAuditLog({
          actorUsername: username,
          actorRole: 'ANONYMOUS',
          action: 'LOGIN_FAILED',
          targetUsername: username,
          metadata: { reason: 'UNKNOWN_USER' },
        });
        return res.status(401).json({
          ok: false,
          code: 'INVALID_CREDENTIALS',
          error: 'Tên đăng nhập hoặc mật khẩu không chính xác.',
        });
      }

      if (!user.isActive) {
        await safeAuditLog({
          actorId: user.id,
          actorUsername: user.username,
          actorRole: user.role,
          action: 'LOGIN_FAILED',
          targetUsername: user.username,
          metadata: { reason: 'ACCOUNT_DISABLED' },
        });
        return res.status(403).json({
          ok: false,
          code: 'ACCOUNT_LOCKED',
          error: 'Tài khoản này đang bị khóa. Vui lòng liên hệ Tổ trưởng Tổ tư vấn.',
        });
      }

      if (user.lockedUntil && new Date(user.lockedUntil).getTime() > Date.now()) {
        localGuard.recordBlocked?.('blockedBruteForce');
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((new Date(user.lockedUntil).getTime() - Date.now()) / 1000)
        );
        res.setHeader('Retry-After', String(retryAfterSeconds));
        return res.status(423).json({
          ok: false,
          code: 'ACCOUNT_TEMP_LOCKED',
          retryAfterSeconds,
          lockedUntil: user.lockedUntil,
          error: `Tài khoản tạm thời bị khóa do đăng nhập sai nhiều lần. Vui lòng thử lại sau ${Math.ceil(
            retryAfterSeconds / 60
          )} phút.`,
        });
      }

      const passwordOk = await verifyPassword(parsed.data.password, user.passwordHash);
      if (!passwordOk) {
        loginLimiter.recordFailure(req, username);
        const attemptInfo = await db.recordFailedLoginAttempt(username, {
          maxAttempts: 5,
          lockDurationMs: 15 * 60 * 1000,
        });
        await safeAuditLog({
          actorId: user.id,
          actorUsername: user.username,
          actorRole: user.role,
          action: 'LOGIN_FAILED',
          targetUsername: user.username,
          metadata: {
            failedAttempts: attemptInfo.failedLoginAttempts,
            locked: Boolean(attemptInfo.locked),
          },
        });
        if (attemptInfo.locked) {
          localGuard.recordBlocked?.('blockedBruteForce');
          await safeAuditLog({
            actorId: user.id,
            actorUsername: user.username,
            actorRole: user.role,
            action: 'LOGIN_LOCKED_ALERT',
            targetUsername: user.username,
            metadata: {
              failedAttempts: attemptInfo.failedLoginAttempts,
              lockedUntil: attemptInfo.lockedUntil,
            },
          });
          broadcastCounselorEvent('security_alert', {
            type: 'LOGIN_LOCKED_ALERT',
            username: user.username,
            failedAttempts: attemptInfo.failedLoginAttempts,
            lockedUntil: attemptInfo.lockedUntil,
            createdAt: new Date().toISOString(),
          });
          const retryAfterSeconds = attemptInfo.lockedUntil
            ? Math.max(1, Math.ceil((new Date(attemptInfo.lockedUntil).getTime() - Date.now()) / 1000))
            : 900;
          res.setHeader('Retry-After', String(retryAfterSeconds));
          return res.status(423).json({
            ok: false,
            code: 'ACCOUNT_TEMP_LOCKED',
            retryAfterSeconds,
            lockedUntil: attemptInfo.lockedUntil,
            error: `Tài khoản bị tạm khóa do đăng nhập sai 5 lần liên tiếp. Vui lòng thử lại sau ${Math.ceil(
              retryAfterSeconds / 60
            )} phút.`,
          });
        }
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

      await safeAuditLog({
        actorId: safeUser.id,
        actorUsername: safeUser.username,
        actorRole: safeUser.role,
        action: 'LOGIN',
        targetUsername: safeUser.username,
        metadata: { mustChangePassword: Boolean(safeUser.mustChangePassword) },
      });

      return res.json({
        ok: true,
        token,
        expiresInSeconds: JWT_EXPIRES_SECONDS,
        mustChangePassword: Boolean(safeUser.mustChangePassword),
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

  app.post('/api/auth/change-password', requireAuth, async (req, res, next) => {
    const parsed = ChangePasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: parsed.error.issues[0]?.message || 'Thông tin đổi mật khẩu không hợp lệ.',
      });
    }

    const nextPassword = String(parsed.data.newPassword || parsed.data.password || '');
    const pwCheck = validateStrongPassword(nextPassword);
    if (!pwCheck.valid) {
      return res.status(400).json({
        ok: false,
        code: pwCheck.code || 'WEAK_PASSWORD',
        error: pwCheck.error,
      });
    }

    try {
      const userWithHash = await db.getUserByUsername(req.user.username);
      if (!userWithHash) {
        return res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Không tìm thấy tài khoản.' });
      }

      if (!req.user.mustChangePassword || parsed.data.currentPassword !== undefined) {
        const currentOk = await verifyPassword(
          String(parsed.data.currentPassword || ''),
          userWithHash.passwordHash
        );
        if (!currentOk) {
          return res.status(401).json({
            ok: false,
            code: 'INVALID_CURRENT_PASSWORD',
            error: 'Mật khẩu hiện tại không chính xác.',
          });
        }
      }

      const passwordHash = await hashPassword(nextPassword);
      const updatedUser = await db.changeUserPassword(req.user.id, passwordHash, {
        mustChangePassword: false,
      });
      if (!updatedUser) {
        return res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Không tìm thấy tài khoản.' });
      }

      const token = signAuthToken(updatedUser, jwtSecret);
      setAuthCookie(res, token, req);

      await safeAuditLog({
        actorId: req.user.id,
        actorUsername: req.user.username,
        actorRole: req.user.role,
        action: 'CHANGE_PASSWORD',
        targetUsername: req.user.username,
      });

      return res.json({
        ok: true,
        token,
        expiresInSeconds: JWT_EXPIRES_SECONDS,
        mustChangePassword: false,
        user: updatedUser,
      });
    } catch (err) {
      return next(err);
    }
  });

  // ==================== COUNSELOR & ADMIN DASHBOARD ====================
  function extractValidCaseCode(raw) {
    const caseCode = String(raw || '').trim().toUpperCase();
    return CASE_CODE_REGEX.test(caseCode) ? caseCode : null;
  }

  function sendInvalidCaseCode(res) {
    return res.status(400).json({
      ok: false,
      code: 'INVALID_CASE_CODE',
      error: 'Mã hồ sơ không hợp lệ (định dạng chuẩn: CASE-YYYY-XXXXXX).',
    });
  }

  app.get('/api/counselor/alerts/stream', requireAuth, requirePasswordChanged, async (req, res) => {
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

  app.get('/api/counselor/templates', requireAuth, requirePasswordChanged, (_req, res) => {
    res.json({
      ok: true,
      templates: QUICK_REPLY_TEMPLATES,
      allowedTags: ALLOWED_CASE_TAGS,
    });
  });

  app.get('/api/counselor/dashboard', requireAuth, requirePasswordChanged, async (req, res, next) => {
    try {
      const rawStatus =
        req.query.status === undefined
          ? undefined
          : typeof req.query.status !== 'string'
            ? '__INVALID__'
            : req.query.status.trim() === ''
              ? undefined
              : normalizeReportStatus(req.query.status, { allowLegacy: true }) || '__INVALID__';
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
    const caseCode = extractValidCaseCode(req.params.caseCode || req.params.tokenId || req.params.code);
    if (!caseCode) return sendInvalidCaseCode(res);
    try {
      const result = await db.getReportByCaseCode(caseCode, { includeMessages: true });
      if (!result) {
        return res.status(404).json({
          ok: false,
          code: 'NOT_FOUND',
          error: 'Không tìm thấy hồ sơ.',
        });
      }
      await safeAuditLog({
        actorId: req.user.id,
        actorUsername: req.user.username,
        actorRole: req.user.role,
        action: 'VIEW_CASE',
        targetCaseCode: caseCode,
      });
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

  app.get(
    '/api/counselor/reports/:caseCode',
    requireAuth,
    requirePasswordChanged,
    handleCounselorGetReport
  );
  app.get(
    '/api/counselor/tickets/:code',
    requireAuth,
    requirePasswordChanged,
    handleCounselorGetReport
  );

  async function handleCounselorUpdateStatus(req, res, next) {
    const caseCode = extractValidCaseCode(req.params.caseCode || req.params.tokenId || req.params.code);
    if (!caseCode) return sendInvalidCaseCode(res);

    const normalizedInputStatus = normalizeReportStatus(req.body?.status, { allowLegacy: false });
    const parsed = StatusUpdateSchema.safeParse({
      status: normalizedInputStatus || String(req.body?.status || '').trim().toUpperCase(),
      reason: req.body?.reason,
    });
    if (!parsed.success || parsed.data.status === 'SEALED_ARCHIVE' || parsed.data.status === 'DELETED') {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: 'Trạng thái cập nhật không hợp lệ.',
      });
    }
    const cleanReason = sanitizeXssText(parsed.data.reason || '').trim();

    try {
      const updated = await db.updateReportStatus(
        caseCode,
        parsed.data.status,
        req.user.username,
        req.user.fullName,
        { reason: cleanReason }
      );
      if (!updated) {
        return res.status(404).json({
          ok: false,
          code: 'NOT_FOUND',
          error: 'Không tìm thấy hồ sơ.',
        });
      }
      await safeAuditLog({
        actorId: req.user.id,
        actorUsername: req.user.username,
        actorRole: req.user.role,
        action: 'UPDATE_STATUS',
        targetCaseCode: caseCode,
        metadata: { status: updated.status, reason: cleanReason },
      });
      broadcastCounselorEvent('status_changed', {
        caseCode: updated.caseCode,
        status: updated.status,
      });
      return res.json({ ok: true, report: updated, ticket: updated });
    } catch (err) {
      if (err.status) {
        return res.status(err.status).json({ ok: false, code: err.code || 'ERROR', error: err.message });
      }
      return next(err);
    }
  }

  app.patch(
    '/api/counselor/reports/:caseCode/status',
    requireAuth,
    requirePasswordChanged,
    handleCounselorUpdateStatus
  );
  app.patch(
    '/api/counselor/tickets/:code/status',
    requireAuth,
    requirePasswordChanged,
    handleCounselorUpdateStatus
  );

  async function handleCounselorPostMessage(req, res, next) {
    const caseCode = extractValidCaseCode(req.params.caseCode || req.params.tokenId || req.params.code);
    if (!caseCode) return sendInvalidCaseCode(res);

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
      const added = await db.addMessage(caseCode, 'COUNSELOR', cleanContent, {
        senderLabel: `${req.user.fullName} (${rolePrefix})`,
        counselorUsername: req.user.username,
        counselorName: req.user.fullName,
        markWaitingStudent: Boolean(parsed.data.markWaitingStudent),
      });
      if (!added) {
        return res.status(404).json({
          ok: false,
          code: 'NOT_FOUND',
          error: 'Không tìm thấy hồ sơ.',
        });
      }

      await safeAuditLog({
        actorId: req.user.id,
        actorUsername: req.user.username,
        actorRole: req.user.role,
        action: 'COUNSELOR_MESSAGE',
        targetCaseCode: caseCode,
      });
      broadcastCounselorEvent('counselor_message', {
        caseCode,
        status: added.status,
        updatedAt: added.updatedAt,
      });

      return res.status(201).json({
        ok: true,
        caseCode,
        message: added.message,
        status: added.status,
        assignedCounselor: added.assignedCounselor,
        assignedCounselorName: added.assignedCounselorName,
        updatedAt: added.updatedAt,
      });
    } catch (err) {
      return next(err);
    }
  }

  app.post(
    '/api/counselor/reports/:caseCode/messages',
    requireAuth,
    requirePasswordChanged,
    handleCounselorPostMessage
  );
  app.post(
    '/api/counselor/tickets/:code/messages',
    requireAuth,
    requirePasswordChanged,
    handleCounselorPostMessage
  );

  app.post(
    '/api/counselor/reports/:caseCode/claim',
    requireAuth,
    requirePasswordChanged,
    async (req, res, next) => {
      const caseCode = extractValidCaseCode(req.params.caseCode);
      if (!caseCode) return sendInvalidCaseCode(res);
      try {
        const updated = await db.claimCase(caseCode, {
          username: req.user.username,
          fullName: req.user.fullName,
        });
        if (!updated) {
          return res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Không tìm thấy hồ sơ.' });
        }
        await safeAuditLog({
          actorId: req.user.id,
          actorUsername: req.user.username,
          actorRole: req.user.role,
          action: 'CLAIM_CASE',
          targetCaseCode: caseCode,
        });
        broadcastCounselorEvent('case_updated', {
          caseCode,
          assignedCounselor: updated.assignedCounselor,
          assignedCounselorName: updated.assignedCounselorName,
          status: updated.status,
        });
        return res.json({ ok: true, report: updated, ticket: updated });
      } catch (err) {
        if (err.status) {
          return res.status(err.status).json({ ok: false, code: err.code || 'ERROR', error: err.message });
        }
        return next(err);
      }
    }
  );

  app.patch(
    '/api/counselor/reports/:caseCode/assign',
    requireAuth,
    requirePasswordChanged,
    requireRole('SUPER_ADMIN'),
    async (req, res, next) => {
      const caseCode = extractValidCaseCode(req.params.caseCode);
      if (!caseCode) return sendInvalidCaseCode(res);
      const parsed = AssignCaseSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          error: 'Thông tin phân công tư vấn viên không hợp lệ.',
        });
      }

      const rawTarget = parsed.data.counselorUsername ?? parsed.data.assignedCounselor ?? null;
      const targetUsername = rawTarget ? String(rawTarget).trim().toLowerCase() : null;

      try {
        let counselorName = null;
        if (targetUsername) {
          const targetUser = await db.getUserByUsername(targetUsername);
          if (!targetUser) {
            return res.status(404).json({
              ok: false,
              code: 'COUNSELOR_NOT_FOUND',
              error: 'Không tìm thấy tài khoản tư vấn viên được phân công.',
            });
          }
          if (!targetUser.isActive) {
            return res.status(400).json({
              ok: false,
              code: 'COUNSELOR_INACTIVE',
              error: 'Tư vấn viên này đang bị khóa, không thể phân công hồ sơ.',
            });
          }
          counselorName = targetUser.fullName;
        }

        const updated = await db.assignCase(caseCode, {
          counselorUsername: targetUsername,
          counselorName,
        });
        if (!updated) {
          return res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Không tìm thấy hồ sơ.' });
        }

        await safeAuditLog({
          actorId: req.user.id,
          actorUsername: req.user.username,
          actorRole: req.user.role,
          action: 'ASSIGN_CASE',
          targetCaseCode: caseCode,
          targetUsername: targetUsername || null,
        });
        broadcastCounselorEvent('case_updated', {
          caseCode,
          assignedCounselor: updated.assignedCounselor,
          assignedCounselorName: updated.assignedCounselorName,
          status: updated.status,
        });
        return res.json({ ok: true, report: updated, ticket: updated });
      } catch (err) {
        return next(err);
      }
    }
  );

  app.post(
    '/api/counselor/reports/:caseCode/notes',
    requireAuth,
    requirePasswordChanged,
    async (req, res, next) => {
      const caseCode = extractValidCaseCode(req.params.caseCode);
      if (!caseCode) return sendInvalidCaseCode(res);
      const parsed = InternalNoteSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          error: parsed.error.issues[0]?.message || 'Nội dung ghi chú nội bộ không hợp lệ.',
        });
      }
      const cleanContent = sanitizeXssText(parsed.data.content).trim();
      if (!cleanContent) {
        return res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          error: 'Nội dung ghi chú nội bộ không hợp lệ.',
        });
      }

      try {
        const result = await db.addInternalNote(caseCode, {
          authorUsername: req.user.username,
          authorName: req.user.fullName,
          authorRole: req.user.role,
          content: cleanContent,
        });
        if (!result) {
          return res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Không tìm thấy hồ sơ.' });
        }
        await safeAuditLog({
          actorId: req.user.id,
          actorUsername: req.user.username,
          actorRole: req.user.role,
          action: 'ADD_INTERNAL_NOTE',
          targetCaseCode: caseCode,
        });
        return res.status(201).json({
          ok: true,
          note: result.note,
          internalNotes: result.internalNotes,
          report: result.report,
        });
      } catch (err) {
        return next(err);
      }
    }
  );

  app.patch(
    '/api/counselor/reports/:caseCode/risk',
    requireAuth,
    requirePasswordChanged,
    async (req, res, next) => {
      const caseCode = extractValidCaseCode(req.params.caseCode);
      if (!caseCode) return sendInvalidCaseCode(res);
      const parsed = UpdateRiskSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          error: parsed.error.issues[0]?.message || 'Thông tin điều chỉnh mức độ rủi ro không hợp lệ.',
        });
      }
      const cleanReason = sanitizeXssText(parsed.data.reason).trim();
      if (cleanReason.length < 3) {
        return res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          error: 'Lý do điều chỉnh mức độ rủi ro phải có ít nhất 3 ký tự.',
        });
      }

      try {
        const updated = await db.updateCaseRiskLevel(caseCode, {
          riskLevel: parsed.data.riskLevel,
          reason: cleanReason,
          changedBy: req.user.username,
        });
        if (!updated) {
          return res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Không tìm thấy hồ sơ.' });
        }
        await safeAuditLog({
          actorId: req.user.id,
          actorUsername: req.user.username,
          actorRole: req.user.role,
          action: 'CHANGE_RISK_LEVEL',
          targetCaseCode: caseCode,
          metadata: { riskLevel: updated.riskLevel, reason: cleanReason },
        });
        broadcastCounselorEvent('case_updated', {
          caseCode,
          riskLevel: updated.riskLevel,
          urgentAlert: updated.urgentAlert,
        });
        const lastRiskChange =
          Array.isArray(updated.riskHistory) && updated.riskHistory.length > 0
            ? updated.riskHistory[updated.riskHistory.length - 1]
            : null;
        if (Number(updated.riskLevel) === 3 && Number(lastRiskChange?.fromLevel || 0) < 3) {
          broadcastCounselorEvent('urgent_report', {
            caseCode: updated.caseCode,
            riskLevel: updated.riskLevel,
            category: updated.category,
            excerpt: updated.evidenceExcerpt,
            authenticityScore: updated.authenticityScore,
            suspectedAiOrEdited: updated.suspectedAiOrEdited,
            aiEngine: updated.aiEngine,
            createdAt: updated.updatedAt || updated.createdAt,
          });
          enqueueBackgroundTask(() =>
            alertDispatcher.dispatchLevel3Alert({
              caseCode: updated.caseCode,
              createdAt: updated.updatedAt || updated.createdAt || new Date(),
            })
          );
        }
        return res.json({ ok: true, report: updated, ticket: updated });
      } catch (err) {
        return next(err);
      }
    }
  );

  app.patch(
    '/api/counselor/reports/:caseCode/tags',
    requireAuth,
    requirePasswordChanged,
    async (req, res, next) => {
      const caseCode = extractValidCaseCode(req.params.caseCode);
      if (!caseCode) return sendInvalidCaseCode(res);
      const parsed = UpdateTagsSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          error: 'Danh sách nhãn phân loại không hợp lệ.',
        });
      }

      const uniqueTags = Array.from(
        new Set(parsed.data.tags.map((t) => sanitizeXssText(t).trim()).filter(Boolean))
      );
      const invalidTags = uniqueTags.filter((t) => !ALLOWED_CASE_TAGS.includes(t));
      if (invalidTags.length > 0) {
        return res.status(400).json({
          ok: false,
          code: 'INVALID_TAG',
          error: `Nhãn không thuộc danh mục cho phép: ${invalidTags.join(', ')}`,
          allowedTags: ALLOWED_CASE_TAGS,
        });
      }

      try {
        const updated = await db.updateCaseTags(caseCode, uniqueTags);
        if (!updated) {
          return res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Không tìm thấy hồ sơ.' });
        }
        await safeAuditLog({
          actorId: req.user.id,
          actorUsername: req.user.username,
          actorRole: req.user.role,
          action: 'UPDATE_TAGS',
          targetCaseCode: caseCode,
          metadata: { tags: updated.tags },
        });
        return res.json({ ok: true, report: updated, ticket: updated });
      } catch (err) {
        return next(err);
      }
    }
  );

  app.patch(
    '/api/counselor/reports/:caseCode/lock',
    requireAuth,
    requirePasswordChanged,
    requireRole('SUPER_ADMIN'),
    async (req, res, next) => {
      const caseCode = extractValidCaseCode(req.params.caseCode);
      if (!caseCode) return sendInvalidCaseCode(res);
      const parsed = SetChatLockSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          error: 'Thông tin khóa/mở khóa trao đổi không hợp lệ.',
        });
      }
      const cleanReason = sanitizeXssText(parsed.data.reason).trim();

      try {
        const updated = await db.setCaseChatLock(caseCode, {
          isChatLocked: parsed.data.isChatLocked,
          lockedBy: req.user.username,
          lockedReason: cleanReason,
        });
        if (!updated) {
          return res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Không tìm thấy hồ sơ.' });
        }
        await safeAuditLog({
          actorId: req.user.id,
          actorUsername: req.user.username,
          actorRole: req.user.role,
          action: parsed.data.isChatLocked ? 'LOCK_CASE' : 'UNLOCK_CASE',
          targetCaseCode: caseCode,
          metadata: { reason: cleanReason, isChatLocked: Boolean(parsed.data.isChatLocked) },
        });
        broadcastCounselorEvent('case_updated', {
          caseCode,
          isChatLocked: updated.isChatLocked,
          lockedBy: updated.lockedBy,
        });
        return res.json({ ok: true, report: updated, ticket: updated });
      } catch (err) {
        return next(err);
      }
    }
  );

  // Tư vấn viên đề xuất xóa ca (Spam/Rác) -> chỉ Tổ trưởng (SUPER_ADMIN) mới có quyền xóa mềm
  app.post(
    '/api/counselor/reports/:caseCode/propose-delete',
    requireAuth,
    requirePasswordChanged,
    async (req, res, next) => {
      const caseCode = extractValidCaseCode(req.params.caseCode);
      if (!caseCode) return sendInvalidCaseCode(res);
      const parsed = DeleteProposalSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          error: parsed.error.issues[0]?.message || 'Lý do đề xuất xóa không hợp lệ.',
        });
      }
      const cleanReason = sanitizeXssText(parsed.data.reason).trim();
      if (cleanReason.length < 3) {
        return res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          error: 'Lý do đề xuất xóa phải có ít nhất 3 ký tự.',
        });
      }

      try {
        const updated = await db.proposeDeleteCase(caseCode, {
          proposedBy: req.user.username,
          reason: cleanReason,
        });
        if (!updated) {
          return res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Không tìm thấy hồ sơ.' });
        }
        await safeAuditLog({
          actorId: req.user.id,
          actorUsername: req.user.username,
          actorRole: req.user.role,
          action: 'PROPOSE_DELETE_CASE',
          targetCaseCode: caseCode,
          metadata: { reason: cleanReason },
        });
        broadcastCounselorEvent('case_updated', {
          caseCode,
          deleteProposed: true,
          deleteProposedBy: req.user.username,
        });
        return res.json({ ok: true, report: updated, ticket: updated });
      } catch (err) {
        if (err.status) {
          return res.status(err.status).json({ ok: false, code: err.code || 'ERROR', error: err.message });
        }
        return next(err);
      }
    }
  );

  // Chỉ SUPER_ADMIN được phép xóa mềm hồ sơ Spam/Rác khỏi danh sách làm việc chính
  app.delete(
    '/api/counselor/reports/:caseCode',
    requireAuth,
    requirePasswordChanged,
    requireRole('SUPER_ADMIN'),
    async (req, res, next) => {
      const caseCode = extractValidCaseCode(req.params.caseCode);
      if (!caseCode) return sendInvalidCaseCode(res);
      const parsed = AdminSoftDeleteSchema.safeParse({
        reason: req.body?.reason ?? req.query?.reason ?? '',
      });
      if (!parsed.success) {
        return res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          error: parsed.error.issues[0]?.message || 'Vui lòng nhập lý do xóa mềm (tối thiểu 3 ký tự).',
        });
      }
      const cleanReason = sanitizeXssText(parsed.data.reason).trim();
      if (cleanReason.length < 3) {
        return res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          error: 'Lý do xóa mềm phải có ít nhất 3 ký tự.',
        });
      }

      try {
        const deletedReport = await db.softDeleteCaseByAdmin(caseCode, {
          adminUsername: req.user.username,
          reason: cleanReason,
          tokenPepper,
        });
        if (!deletedReport) {
          return res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Không tìm thấy hồ sơ.' });
        }
        await safeAuditLog({
          actorId: req.user.id,
          actorUsername: req.user.username,
          actorRole: req.user.role,
          action: 'ADMIN_SOFT_DELETE_CASE',
          targetCaseCode: caseCode,
          metadata: { reason: cleanReason },
        });
        broadcastCounselorEvent('case_sealed', {
          caseCode,
          status: 'DELETED',
          sealedReason: 'ADMIN_DELETED',
        });
        return res.json({
          ok: true,
          deleted: true,
          sealed: true,
          report: deletedReport,
          ticket: deletedReport,
        });
      } catch (err) {
        if (err.status) {
          return res.status(err.status).json({ ok: false, code: err.code || 'ERROR', error: err.message });
        }
        return next(err);
      }
    }
  );

  // ==================== BẢNG XẾP HẠNG TỔ TƯ VẤN (BAYESIAN LEADERBOARD) ====================
  app.get('/api/admin/leaderboard', requireAuth, requirePasswordChanged, async (req, res, next) => {
    const qParsed = LeaderboardQuerySchema.safeParse({
      timeframe: typeof req.query.timeframe === 'string' ? req.query.timeframe.trim() : undefined,
    });
    if (!qParsed.success) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        error: 'Khung thời gian bảng xếp hạng không hợp lệ.',
      });
    }
    try {
      const data = await db.getCounselorLeaderboard({
        timeframe: qParsed.data.timeframe,
        viewerRole: req.user.role,
        viewerUsername: req.user.username,
      });
      return res.json({ ok: true, ...data });
    } catch (err) {
      return next(err);
    }
  });

  // ==================== KHO NIÊM PHONG BẰNG CHỨNG (BREAK-GLASS - CHỈ SUPER_ADMIN) ====================
  app.get(
    '/api/admin/vault',
    requireAuth,
    requirePasswordChanged,
    requireRole('SUPER_ADMIN'),
    async (_req, res, next) => {
      try {
        const cases = await db.listSealedVaultCases();
        return res.json({ ok: true, cases });
      } catch (err) {
        return next(err);
      }
    }
  );

  app.post(
    '/api/admin/vault/:caseCode/unseal',
    requireAuth,
    requirePasswordChanged,
    requireRole('SUPER_ADMIN'),
    async (req, res, next) => {
      const caseCode = extractValidCaseCode(req.params.caseCode);
      if (!caseCode) return sendInvalidCaseCode(res);

      const parsed = VaultUnsealSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          error:
            parsed.error.issues[0]?.message ||
            'Cần mật khẩu Tổ trưởng và lý do mở niêm phong tối thiểu 15 ký tự.',
        });
      }

      const cleanReason = sanitizeXssText(parsed.data.reason).trim();
      if (cleanReason.length < 15) {
        return res.status(400).json({
          ok: false,
          code: 'INSUFFICIENT_REASON',
          error: 'Lý do mở niêm phong bằng chứng phải có tối thiểu 15 ký tự.',
        });
      }

      try {
        const liveUser = await db.getUserByUsername(req.user.username);
        if (!liveUser || !liveUser.passwordHash) {
          return res.status(401).json({
            ok: false,
            code: 'REAUTH_FAILED',
            error: 'Không thể xác thực tài khoản Tổ trưởng.',
          });
        }
        const pwOk = await verifyPassword(parsed.data.password, liveUser.passwordHash);
        if (!pwOk) {
          await safeAuditLog({
            actorId: req.user.id,
            actorUsername: req.user.username,
            actorRole: req.user.role,
            action: 'UNSEAL_EVIDENCE_DENIED',
            targetCaseCode: caseCode,
            metadata: { reason: 'WRONG_PASSWORD' },
          });
          return res.status(401).json({
            ok: false,
            code: 'REAUTH_FAILED',
            error: 'Mật khẩu xác thực Tổ trưởng không chính xác.',
          });
        }

        const result = await db.unsealVaultCase(caseCode, { tokenPepper });
        if (!result) {
          return res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Không tìm thấy hồ sơ trong kho.' });
        }

        await safeAuditLog({
          actorId: req.user.id,
          actorUsername: req.user.username,
          actorRole: req.user.role,
          action: 'UNSEAL_EVIDENCE_VIEW',
          targetCaseCode: caseCode,
          metadata: {
            reason: cleanReason,
            integrityValid: result.integrity.valid,
            tamperDetected: result.integrity.tamperDetected,
          },
        });

        return res.json({
          ok: true,
          report: result.report,
          messages: result.messages,
          integrity: result.integrity,
          reasonRecorded: cleanReason,
        });
      } catch (err) {
        return next(err);
      }
    }
  );

  // ==================== SUPER_ADMIN ONLY: QUẢN LÝ TÀI KHOẢN & AUDIT LOGS ====================
  app.get(
    '/api/admin/users',
    requireAuth,
    requirePasswordChanged,
    requireRole('SUPER_ADMIN'),
    async (_req, res, next) => {
      try {
        const users = await db.listUsers();
        res.json({ ok: true, users });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/admin/users',
    requireAuth,
    requirePasswordChanged,
    requireRole('SUPER_ADMIN'),
    async (req, res, next) => {
      const parsed = CreateUserSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          error: parsed.error.issues[0]?.message || 'Thông tin tài khoản không hợp lệ.',
        });
      }

      const pwCheck = validateStrongPassword(parsed.data.password);
      if (!pwCheck.valid) {
        return res.status(400).json({
          ok: false,
          code: pwCheck.code || 'WEAK_PASSWORD',
          error: pwCheck.error,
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
          mustChangePassword: true,
        });
        await safeAuditLog({
          actorId: req.user.id,
          actorUsername: req.user.username,
          actorRole: req.user.role,
          action: 'CREATE_USER',
          targetUsername: user.username,
          metadata: { role: user.role },
        });
        return res.status(201).json({ ok: true, user });
      } catch (err) {
        if (err.status) {
          return res.status(err.status).json({ ok: false, code: err.code || 'ERROR', error: err.message });
        }
        return next(err);
      }
    }
  );

  app.patch(
    '/api/admin/users/:id',
    requireAuth,
    requirePasswordChanged,
    requireRole('SUPER_ADMIN'),
    async (req, res, next) => {
      const idParsed = ObjectIdParamSchema.safeParse(req.params.id);
      if (!idParsed.success) {
        return res.status(400).json({
          ok: false,
          code: 'INVALID_USER_ID',
          error: 'Mã tài khoản không đúng định dạng.',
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
        if (!updated.isActive || sanitizedUpdates.role !== undefined) {
          revokeCounselorAlerts(updated.id);
        }
        await safeAuditLog({
          actorId: req.user.id,
          actorUsername: req.user.username,
          actorRole: req.user.role,
          action: 'UPDATE_USER',
          targetUsername: updated.username,
          metadata: sanitizedUpdates,
        });
        return res.json({ ok: true, user: updated });
      } catch (err) {
        if (err.status) {
          return res.status(err.status).json({ ok: false, code: err.code || 'ERROR', error: err.message });
        }
        return next(err);
      }
    }
  );

  app.patch(
    '/api/admin/users/:id/password',
    requireAuth,
    requirePasswordChanged,
    requireRole('SUPER_ADMIN'),
    async (req, res, next) => {
      const idParsed = ObjectIdParamSchema.safeParse(req.params.id);
      if (!idParsed.success) {
        return res.status(400).json({
          ok: false,
          code: 'INVALID_USER_ID',
          error: 'Mã tài khoản không đúng định dạng.',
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

      const pwCheck = validateStrongPassword(parsed.data.password);
      if (!pwCheck.valid) {
        return res.status(400).json({
          ok: false,
          code: pwCheck.code || 'WEAK_PASSWORD',
          error: pwCheck.error,
        });
      }

      try {
        const passwordHash = await hashPassword(parsed.data.password);
        const updated = await db.updateUserPassword(idParsed.data, passwordHash, {
          mustChangePassword: true,
        });
        if (!updated) {
          return res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Không tìm thấy tài khoản.' });
        }
        revokeCounselorAlerts(updated.id);
        await safeAuditLog({
          actorId: req.user.id,
          actorUsername: req.user.username,
          actorRole: req.user.role,
          action: 'RESET_PASSWORD',
          targetUsername: updated.username,
        });
        return res.json({ ok: true, user: updated });
      } catch (err) {
        return next(err);
      }
    }
  );

  app.post(
    '/api/admin/users/:id/force-logout',
    requireAuth,
    requirePasswordChanged,
    requireRole('SUPER_ADMIN'),
    async (req, res, next) => {
      const idParsed = ObjectIdParamSchema.safeParse(req.params.id);
      if (!idParsed.success) {
        return res.status(400).json({
          ok: false,
          code: 'INVALID_USER_ID',
          error: 'Mã tài khoản không đúng định dạng.',
        });
      }

      try {
        const updated = await db.forceLogoutUser(idParsed.data);
        if (!updated) {
          return res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Không tìm thấy tài khoản.' });
        }
        revokeCounselorAlerts(updated.id);
        await safeAuditLog({
          actorId: req.user.id,
          actorUsername: req.user.username,
          actorRole: req.user.role,
          action: 'FORCE_LOGOUT',
          targetUsername: updated.username,
        });
        return res.json({ ok: true, user: updated });
      } catch (err) {
        return next(err);
      }
    }
  );

  app.delete(
    '/api/admin/users/:id',
    requireAuth,
    requirePasswordChanged,
    requireRole('SUPER_ADMIN'),
    async (req, res, next) => {
      const idParsed = ObjectIdParamSchema.safeParse(req.params.id);
      if (!idParsed.success) {
        return res.status(400).json({
          ok: false,
          code: 'INVALID_USER_ID',
          error: 'Mã tài khoản không đúng định dạng.',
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
        await safeAuditLog({
          actorId: req.user.id,
          actorUsername: req.user.username,
          actorRole: req.user.role,
          action: 'DELETE_USER',
          targetUsername: deleted.username,
        });
        return res.json({ ok: true, user: deleted });
      } catch (err) {
        if (err.status) {
          return res.status(err.status).json({ ok: false, code: err.code || 'ERROR', error: err.message });
        }
        return next(err);
      }
    }
  );

  app.get(
    '/api/admin/audit-logs',
    requireAuth,
    requirePasswordChanged,
    requireRole('SUPER_ADMIN'),
    async (req, res, next) => {
      const qParsed = AuditLogsQuerySchema.safeParse({
        action: typeof req.query.action === 'string' ? req.query.action : undefined,
        actorUsername: typeof req.query.actorUsername === 'string' ? req.query.actorUsername : undefined,
        targetCaseCode: typeof req.query.targetCaseCode === 'string' ? req.query.targetCaseCode : undefined,
        page: req.query.page,
        limit: req.query.limit,
      });
      if (!qParsed.success) {
        return res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          error: 'Bộ lọc nhật ký hoạt động không hợp lệ.',
        });
      }
      try {
        const data = await db.queryAuditLogs(qParsed.data);
        return res.json({ ok: true, ...data });
      } catch (err) {
        return next(err);
      }
    }
  );

  app.get(
    '/api/admin/system-health',
    requireAuth,
    requirePasswordChanged,
    requireRole('SUPER_ADMIN'),
    async (_req, res, next) => {
      try {
        const [dbOk, analytics] = await Promise.all([db.ping(), db.getExpandedAnalytics()]);
        const mem = process.memoryUsage();
        const nativeLoaded = Boolean(nativeCore.isNativeLoaded?.());
        const guardMeta = getSafeGuardMeta();
        const poolSummary = apiKeyPool.getPoolStatus();
        const poolDetails =
          typeof apiKeyPool.getDetailedPoolStatus === 'function'
            ? apiKeyPool.getDetailedPoolStatus()
            : [];
        const geminiKeys = {
          ...poolSummary,
          keys: poolDetails,
        };
        return res.json({
          ok: true,
          mongodb: {
            connected: Boolean(dbOk),
            mode: db.mode || 'mongodb',
          },
          db: {
            ok: Boolean(dbOk),
            mode: db.mode || 'mongodb',
          },
          nativeCore: {
            loaded: nativeLoaded,
            engine: nativeLoaded ? 'rust-napi' : 'js-fallback',
          },
          ocr: {
            enabled: Boolean(ocrService?.enabled),
          },
          geminiKeys,
          apiKeyPool: geminiKeys,
          localGuard: guardMeta,
          guard: guardMeta,
          analytics,
          memory: {
            rssMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
            heapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10,
          },
          uptimeSeconds: Math.round(process.uptime()),
          timestamp: new Date().toISOString(),
        });
      } catch (err) {
        return next(err);
      }
    }
  );

  function escapeCsvCell(value) {
    const raw = String(value ?? '');
    const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
    return `"${safe.replace(/"/g, '""')}"`;
  }

  app.get(
    '/api/admin/analytics/export',
    requireAuth,
    requirePasswordChanged,
    requireRole('SUPER_ADMIN'),
    async (req, res, next) => {
      const format = String(req.query.format || 'json').trim().toLowerCase();
      if (format !== 'json' && format !== 'csv') {
        return res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          error: 'Định dạng xuất dữ liệu chỉ hỗ trợ json hoặc csv.',
        });
      }
      try {
        const [analytics, reports] = await Promise.all([
          db.getExpandedAnalytics(),
          db.listReportsPrioritized(),
        ]);
        const cases = reports.map((r) => ({
          caseCode: r.caseCode,
          gradeLevel: r.gradeLevel,
          riskLevel: r.riskLevel,
          category: r.category,
          status: r.status,
          tags: Array.isArray(r.tags) ? r.tags : [],
          isDuplicate: Boolean(r.isDuplicate),
          duplicateOfCaseCode: r.duplicateOfCaseCode || null,
          authenticityScore: r.authenticityScore ?? 100,
          suspectedAiOrEdited: Boolean(r.suspectedAiOrEdited),
          assignedCounselor: r.assignedCounselor || null,
          createdAt: r.createdAt,
          firstCounselorReplyAt: r.firstCounselorReplyAt || null,
          resolvedAt: r.resolvedAt || null,
        }));

        await safeAuditLog({
          actorId: req.user.id,
          actorUsername: req.user.username,
          actorRole: req.user.role,
          action: 'EXPORT_REPORT',
          metadata: { format, exportedCasesCount: cases.length },
        });

        if (format === 'csv') {
          const header = [
            'caseCode',
            'gradeLevel',
            'riskLevel',
            'category',
            'status',
            'tags',
            'isDuplicate',
            'duplicateOfCaseCode',
            'authenticityScore',
            'suspectedAiOrEdited',
            'assignedCounselor',
            'createdAt',
            'firstCounselorReplyAt',
            'resolvedAt',
          ];
          const rows = [
            header.join(','),
            ...cases.map((c) =>
              [
                c.caseCode,
                c.gradeLevel,
                c.riskLevel,
                c.category,
                c.status,
                c.tags.join('|'),
                c.isDuplicate,
                c.duplicateOfCaseCode || '',
                c.authenticityScore,
                c.suspectedAiOrEdited,
                c.assignedCounselor || '',
                c.createdAt || '',
                c.firstCounselorReplyAt || '',
                c.resolvedAt || '',
              ]
                .map(escapeCsvCell)
                .join(',')
            ),
          ];
          res.setHeader('Content-Type', 'text/csv; charset=utf-8');
          res.setHeader('Content-Disposition', 'attachment; filename="safeschool-analytics.csv"');
          return res.send(`\uFEFF${rows.join('\n')}`);
        }

        return res.json({
          ok: true,
          exportedAt: new Date().toISOString(),
          analytics,
          cases,
        });
      } catch (err) {
        return next(err);
      }
    }
  );

  app.use('/api', (_req, res) => {
    res.status(404).json({
      ok: false,
      code: 'NOT_FOUND',
      error: 'Không tìm thấy đường dẫn yêu cầu.',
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
        error: 'Dữ liệu gửi lên không đúng định dạng.',
      });
    }
    const status = Number(err?.status || err?.statusCode || 500);
    const isProdEnv = process.env.NODE_ENV === 'production';
    let safeMessage = 'Hệ thống đang bận, bạn vui lòng thử lại sau ít giây nhé.';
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
      error: status >= 500 ? 'Hệ thống đang bận, bạn vui lòng thử lại sau ít giây nhé.' : safeMessage,
    });
  });

  return {
    app,
    db,
    ocrService,
    apiKeyPool,
    localGuard,
    lookupLimiter,
    analyzeCache,
    alertDispatcher,
    drainBackgroundTasks,
  };
}

async function startServer() {
  const bootStartedAt = Date.now();
  const PORT = Number(process.env.PORT || 3000);
  if (!Number.isInteger(PORT) || PORT <= 0 || PORT > 65535) {
    throw new Error(`Giá trị PORT không hợp lệ: "${process.env.PORT}"`);
  }
  const HOST = String(process.env.HOST || '0.0.0.0').trim() || '0.0.0.0';

  const db = await connectMongoDatabase(process.env.MONGODB_URI);
  const dbReadyMs = Date.now() - bootStartedAt;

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
  const { app, ocrService, localGuard, lookupLimiter, analyzeCache, drainBackgroundTasks } =
    createApp({ db });

  const ocrStatus = ocrService?.getStatus?.() || {};
  const shouldWarmUpOcr =
    process.env.OCR_WARMUP_ON_BOOT === 'true' || ocrStatus.backend === 'tesseract-native-cli';

  const server = await new Promise((resolve, reject) => {
    let settled = false;
    const onError = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const httpServer = app.listen(PORT, HOST, (listenErr) => {
      if (settled) return;
      settled = true;
      httpServer.removeListener('error', onError);
      if (listenErr) {
        reject(listenErr);
        return;
      }
      resolve(httpServer);
    });
    httpServer.once('error', onError);
  });

  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  server.on('error', (err) => {
    console.error('[SafeSchool AI] Lỗi HTTP server:', err?.message || err);
  });

  const addr = server.address();
  const boundHost = addr && typeof addr === 'object' ? addr.address : HOST;
  const boundPort = addr && typeof addr === 'object' ? addr.port : PORT;
  console.log(
    `SafeSchool AI đang chạy tại http://${boundHost}:${boundPort} | DB: MongoDB (${dbReadyMs}ms) | Model: ${resolveDefaultModel()} | API Keys Pool: ${keyCount} | OCR: ${ocrStatus.backend || 'unknown'}${shouldWarmUpOcr ? ' (warmup)' : ' (lazy)'} | Boot: ${Date.now() - bootStartedAt}ms`
  );

  if (shouldWarmUpOcr) {
    ocrService?.warmUp?.().catch(() => {});
  }

  let isShuttingDown = false;
  const shutdown = async () => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    const forceExitTimer = setTimeout(() => {
      process.exit(1);
    }, 8000);
    forceExitTimer.unref?.();

    server.closeAllConnections?.();
    server.close(async () => {
      localGuard?.destroy?.();
      lookupLimiter?.destroy?.();
      analyzeCache?.destroy?.();
      await drainBackgroundTasks?.();
      await ocrService.terminate();
      await db.close();
      clearTimeout(forceExitTimer);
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
