'use strict';

const crypto = require('node:crypto');
const mongoose = require('mongoose');

const ALLOWED_GRADES = ['10', '11', '12', 'ANONYMOUS'];
const ALLOWED_RISK_LEVELS = [1, 2, 3];
const ALLOWED_STATUSES = [
  'NEW',
  'IN_PROGRESS',
  'WAITING_STUDENT',
  'RESOLVED',
  'SEALED_ARCHIVE',
  'DELETED',
];
const LEGACY_STATUS_MAP = {
  pending: 'NEW',
  in_progress: 'IN_PROGRESS',
  resolved: 'RESOLVED',
};
const SEALED_REASONS = ['STUDENT_RATED_AND_CLOSED', 'STUDENT_DELETED', 'ADMIN_DELETED'];
const ALLOWED_TIMEFRAMES = ['week', 'month', 'semester', 'all'];
const ALLOWED_USER_ROLES = ['SUPER_ADMIN', 'COUNSELOR'];
const ALLOWED_MESSAGE_ROLES = ['STUDENT', 'AI', 'COUNSELOR'];
const CROCKFORD_SAFE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const TOKEN_ID_REGEX = /^SS-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}(?:-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}){4,5}$/;
const CASE_CODE_REGEX = /^CASE-\d{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4,8}$/;
const TOKEN_HASH_REGEX = /^[0-9a-f]{64}$/;

function normalizeReportStatus(rawStatus, { allowLegacy = false } = {}) {
  const clean = String(rawStatus || '').trim();
  if (!clean) return null;
  const upper = clean.toUpperCase();
  if (ALLOWED_STATUSES.includes(upper)) return upper;
  if (allowLegacy) {
    const mapped = LEGACY_STATUS_MAP[clean.toLowerCase()];
    if (mapped) return mapped;
  }
  return null;
}

function randomCrockfordChars(length) {
  let out = '';
  const limit = Math.floor(256 / CROCKFORD_SAFE_ALPHABET.length) * CROCKFORD_SAFE_ALPHABET.length; // 248 (uniform)
  while (out.length < length) {
    const buf = crypto.randomBytes(Math.max(16, length * 2));
    for (let i = 0; i < buf.length && out.length < length; i += 1) {
      if (buf[i] < limit) {
        out += CROCKFORD_SAFE_ALPHABET[buf[i] % CROCKFORD_SAFE_ALPHABET.length];
      }
    }
  }
  return out;
}

function generateTokenId(groups = 5, groupLen = 4) {
  const raw = randomCrockfordChars(groups * groupLen);
  const parts = [];
  for (let i = 0; i < groups; i += 1) {
    parts.push(raw.slice(i * groupLen, (i + 1) * groupLen));
  }
  return `SS-${parts.join('-')}`;
}

function generateCaseCode(year = new Date().getUTCFullYear()) {
  return `CASE-${Number(year)}-${randomCrockfordChars(6)}`;
}

const internalNoteSchema = new mongoose.Schema(
  {
    authorUsername: {
      type: String,
      required: true,
      trim: true,
      maxlength: 64,
    },
    authorName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    authorRole: {
      type: String,
      enum: ALLOWED_USER_ROLES,
      required: true,
    },
    content: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 12000,
    },
    createdAt: {
      type: Date,
      default: Date.now,
    },
  },
  {
    _id: true,
    versionKey: false,
  }
);

const riskHistoryEntrySchema = new mongoose.Schema(
  {
    fromLevel: {
      type: Number,
      enum: ALLOWED_RISK_LEVELS,
      required: true,
    },
    toLevel: {
      type: Number,
      enum: ALLOWED_RISK_LEVELS,
      required: true,
    },
    reason: {
      type: String,
      required: true,
      trim: true,
      maxlength: 600,
    },
    changedBy: {
      type: String,
      required: true,
      trim: true,
      maxlength: 64,
    },
    changedAt: {
      type: Date,
      default: Date.now,
    },
  },
  {
    _id: true,
    versionKey: false,
  }
);

const statusHistoryEntrySchema = new mongoose.Schema(
  {
    from: {
      type: String,
      enum: [...ALLOWED_STATUSES, null],
      default: null,
    },
    to: {
      type: String,
      enum: ALLOWED_STATUSES,
      required: true,
    },
    changedBy: {
      type: String,
      required: true,
      trim: true,
      maxlength: 64,
    },
    reason: {
      type: String,
      default: '',
      trim: true,
      maxlength: 600,
    },
    at: {
      type: Date,
      default: Date.now,
    },
  },
  {
    _id: true,
    versionKey: false,
  }
);

/**
 * Collection: reports
 * Zero-Knowledge & Zero-Identity:
 * - TUYỆT ĐỐI KHÔNG lưu plaintext tokenId, IP, User-Agent, họ tên thật hay SĐT.
 * - Lưu caseCode (CASE-YYYY-XXXXXX) cho Tổ tư vấn và tokenHash (64-hex HMAC-SHA256) cho tra cứu ẩn danh.
 * - Khi Token Shredding được kích hoạt, tokenHash chuyển thành null (unique + sparse index).
 * - Các trường nội dung nhạy cảm được mã hóa AES-256-GCM trước khi lưu.
 */
const reportSchema = new mongoose.Schema(
  {
    caseCode: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      match: CASE_CODE_REGEX,
    },
    tokenHash: {
      type: String,
      required: false,
      default: null,
      lowercase: true,
      trim: true,
      validate: {
        validator(val) {
          return val === null || val === undefined || TOKEN_HASH_REGEX.test(String(val));
        },
        message: 'tokenHash phải là null hoặc chuỗi 64 ký tự hex HMAC-SHA256.',
      },
    },
    pinHash: {
      type: String,
      default: null,
    },
    hasPin: {
      type: Boolean,
      default: false,
    },
    gradeLevel: {
      type: String,
      enum: ALLOWED_GRADES,
      default: 'ANONYMOUS',
    },
    textContent: {
      type: String,
      default: '',
      maxlength: 32000,
    },
    ocrText: {
      type: String,
      default: '',
      maxlength: 64000,
    },
    studentNote: {
      type: String,
      default: '',
      maxlength: 12000,
    },
    evidenceImage: {
      type: String,
      default: null,
    },
    imageHash: {
      type: String,
      default: null,
      index: true,
    },
    imagePerceptualHash: {
      type: String,
      default: null,
      index: true,
    },
    imagePhash: {
      type: String,
      default: null,
      index: true,
    },
    authenticityScore: {
      type: Number,
      min: 0,
      max: 100,
      default: 100,
    },
    suspectedAiOrEdited: {
      type: Boolean,
      default: false,
      index: true,
    },
    forensicsReasons: {
      type: [String],
      default: [],
    },
    contentHash: {
      type: String,
      default: '',
      index: true,
    },
    contentTokens: {
      type: [String],
      default: [],
    },
    isDuplicate: {
      type: Boolean,
      default: false,
      index: true,
    },
    duplicateOfCaseCode: {
      type: String,
      default: null,
      uppercase: true,
      trim: true,
    },
    duplicateReason: {
      type: String,
      default: null,
    },
    riskLevel: {
      type: Number,
      enum: ALLOWED_RISK_LEVELS,
      required: true,
      index: true,
    },
    urgentAlert: {
      type: Boolean,
      default: false,
      index: true,
    },
    category: {
      type: String,
      required: true,
      trim: true,
      maxlength: 160,
    },
    confidenceScore: {
      type: Number,
      min: 0,
      max: 100,
      default: 85,
    },
    evidenceExcerpt: {
      type: String,
      default: '',
      maxlength: 4000,
    },
    detectedSignals: {
      type: String,
      default: '',
      maxlength: 12000,
    },
    legalPsychImpact: {
      type: String,
      default: '',
      maxlength: 8000,
    },
    psychologicalFirstAid: {
      type: String,
      default: '',
      maxlength: 16000,
    },
    actionableSteps: {
      type: [String],
      default: [],
    },
    tags: {
      type: [String],
      default: [],
      index: true,
    },
    isChatLocked: {
      type: Boolean,
      default: false,
      index: true,
    },
    lockedBy: {
      type: String,
      default: null,
      trim: true,
    },
    lockedReason: {
      type: String,
      default: '',
      maxlength: 500,
    },
    status: {
      type: String,
      enum: ALLOWED_STATUSES,
      default: 'NEW',
      index: true,
    },
    statusHistory: {
      type: [statusHistoryEntrySchema],
      default: [],
    },
    assignedCounselor: {
      type: String,
      default: null,
      trim: true,
      index: true,
    },
    assignedCounselorName: {
      type: String,
      default: null,
      trim: true,
    },
    assignedAt: {
      type: Date,
      default: null,
    },
    firstCounselorReplyAt: {
      type: Date,
      default: null,
    },
    resolvedAt: {
      type: Date,
      default: null,
    },
    internalNotes: {
      type: [internalNoteSchema],
      default: [],
    },
    riskHistory: {
      type: [riskHistoryEntrySchema],
      default: [],
    },
    isPublicLookupRevoked: {
      type: Boolean,
      default: false,
      index: true,
    },
    revokedAt: {
      type: Date,
      default: null,
    },
    isSealedEvidence: {
      type: Boolean,
      default: false,
      index: true,
    },
    sealedAt: {
      type: Date,
      default: null,
    },
    sealedReason: {
      type: String,
      enum: [...SEALED_REASONS, null],
      default: null,
    },
    evidenceIntegrityHash: {
      type: String,
      default: null,
      lowercase: true,
      trim: true,
      validate: {
        validator(val) {
          return val === null || val === undefined || TOKEN_HASH_REGEX.test(String(val));
        },
        message: 'evidenceIntegrityHash không hợp lệ.',
      },
    },
    deleteProposed: {
      type: Boolean,
      default: false,
      index: true,
    },
    deleteProposedBy: {
      type: String,
      default: null,
      trim: true,
      maxlength: 64,
    },
    deleteProposedReason: {
      type: String,
      default: '',
      trim: true,
      maxlength: 600,
    },
    deleteProposedAt: {
      type: Date,
      default: null,
    },
    deletedAt: {
      type: Date,
      default: null,
    },
    deletedBy: {
      type: String,
      default: null,
      trim: true,
      maxlength: 64,
    },
    deletedReason: {
      type: String,
      default: '',
      trim: true,
      maxlength: 600,
    },
    studentRated: {
      type: Boolean,
      default: false,
    },
    ratingScore: {
      type: Number,
      min: 1,
      max: 5,
      default: null,
    },
    aiEngine: {
      type: String,
      enum: ['CLOUD_GEMINI', 'LOCAL_FALLBACK', 'DEDUP_CACHE', 'LAYER1_GUARD'],
      default: 'CLOUD_GEMINI',
    },
  },
  {
    collection: 'reports',
    timestamps: true,
    strict: true,
    versionKey: false,
  }
);

reportSchema.index(
  { caseCode: 1 },
  { unique: true, partialFilterExpression: { caseCode: { $type: 'string' } } }
);
reportSchema.index(
  { tokenHash: 1 },
  { unique: true, partialFilterExpression: { tokenHash: { $type: 'string' } } }
);
reportSchema.index({ riskLevel: -1, createdAt: -1 });
reportSchema.index({ status: 1, createdAt: -1 });
reportSchema.index({ status: 1, riskLevel: -1, createdAt: -1 });
reportSchema.index({ imageHash: 1, createdAt: -1 });
reportSchema.index({ contentHash: 1, createdAt: -1 });
reportSchema.index({ assignedCounselor: 1, status: 1, createdAt: -1 });
reportSchema.index({ isSealedEvidence: 1, status: 1, riskLevel: -1, createdAt: -1 });
reportSchema.index({ isSealedEvidence: 1, sealedAt: -1 });
reportSchema.index({ createdAt: -1 });

/**
 * Collection: messages
 * Lịch sử chat 2 chiều ẩn danh gắn với caseCode (STUDENT | AI | COUNSELOR).
 * Nội dung content được mã hóa AES-256-GCM với AAD = caseCode.
 */
const messageSchema = new mongoose.Schema(
  {
    caseCode: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      index: true,
      match: CASE_CODE_REGEX,
    },
    senderRole: {
      type: String,
      enum: ALLOWED_MESSAGE_ROLES,
      required: true,
    },
    senderLabel: {
      type: String,
      default: '',
      maxlength: 100,
    },
    content: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 16000,
    },
  },
  {
    collection: 'messages',
    timestamps: true,
    strict: true,
    versionKey: false,
  }
);

messageSchema.index({ caseCode: 1, createdAt: 1 });

/**
 * Collection: users
 * Tài khoản Quản trị & Tư vấn viên (RBAC: SUPER_ADMIN | COUNSELOR).
 */
const userSchema = new mongoose.Schema(
  {
    username: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      minlength: 3,
      maxlength: 40,
      match: /^[a-z0-9._-]+$/,
    },
    passwordHash: {
      type: String,
      required: true,
    },
    fullName: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 100,
    },
    role: {
      type: String,
      enum: ALLOWED_USER_ROLES,
      required: true,
      default: 'COUNSELOR',
      index: true,
    },
    isActive: {
      type: Boolean,
      default: true,
      index: true,
    },
    tokenVersion: {
      type: Number,
      default: 0,
    },
    mustChangePassword: {
      type: Boolean,
      default: false,
    },
    failedLoginAttempts: {
      type: Number,
      default: 0,
    },
    lockedUntil: {
      type: Date,
      default: null,
    },
    createdBy: {
      type: String,
      default: 'SYSTEM',
      trim: true,
    },
    lastLogin: {
      type: Date,
      default: null,
    },
  },
  {
    collection: 'users',
    timestamps: true,
    strict: true,
    versionKey: false,
  }
);

/**
 * Collection: audit_logs (BẤT BIẾN / APPEND-ONLY)
 * Chặn mọi thao tác chỉnh sửa hoặc xóa từ tầng Mongoose hook.
 */
const auditLogSchema = new mongoose.Schema(
  {
    actorId: {
      type: String,
      default: null,
      trim: true,
    },
    actorUsername: {
      type: String,
      default: 'SYSTEM',
      trim: true,
      index: true,
    },
    actorRole: {
      type: String,
      default: 'SYSTEM',
      trim: true,
    },
    action: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      index: true,
    },
    targetCaseCode: {
      type: String,
      default: null,
      uppercase: true,
      trim: true,
      index: true,
    },
    targetUsername: {
      type: String,
      default: null,
      trim: true,
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    createdAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
  },
  {
    collection: 'audit_logs',
    timestamps: false,
    strict: true,
    versionKey: false,
  }
);

auditLogSchema.index({ createdAt: -1 });
auditLogSchema.index({ action: 1, createdAt: -1 });

function throwImmutableAuditError() {
  const err = new Error('Nhật ký kiểm toán (audit_logs) là bất biến, không được phép sửa hoặc xóa.');
  err.status = 403;
  err.code = 'AUDIT_LOG_IMMUTABLE';
  throw err;
}

for (const hookName of [
  'updateOne',
  'updateMany',
  'findOneAndUpdate',
  'findByIdAndUpdate',
  'replaceOne',
  'deleteOne',
  'deleteMany',
  'findOneAndDelete',
  'findOneAndRemove',
  'findByIdAndDelete',
]) {
  auditLogSchema.pre(hookName, { document: true, query: true }, function preImmutableAudit() {
    throwImmutableAuditError();
  });
}

auditLogSchema.pre('save', function preSaveImmutableAudit() {
  if (!this.isNew) {
    throwImmutableAuditError();
  }
});

const counselorFeedbackSchema = new mongoose.Schema(
  {
    caseCode: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      match: CASE_CODE_REGEX,
    },
    counselorId: {
      type: String,
      default: null,
      trim: true,
      index: true,
    },
    counselorUsername: {
      type: String,
      default: null,
      trim: true,
      lowercase: true,
      index: true,
    },
    counselorName: {
      type: String,
      default: null,
      trim: true,
    },
    rating: {
      type: Number,
      required: true,
      min: 1,
      max: 5,
    },
    criteria: {
      speed: { type: Number, required: true, min: 1, max: 5 },
      empathy: { type: Number, required: true, min: 1, max: 5 },
      helpfulness: { type: Number, required: true, min: 1, max: 5 },
    },
    commentEncrypted: {
      type: String,
      default: '',
      maxlength: 8000,
    },
    responseTimeMinutes: {
      type: Number,
      default: null,
      min: 0,
    },
    createdAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
  },
  {
    collection: 'counselor_feedbacks',
    timestamps: false,
    strict: true,
    versionKey: false,
  }
);

counselorFeedbackSchema.index(
  { caseCode: 1 },
  { unique: true, partialFilterExpression: { caseCode: { $type: 'string' } } }
);
counselorFeedbackSchema.index({ counselorUsername: 1, createdAt: -1 });
counselorFeedbackSchema.index({ createdAt: -1 });

const ReportModel = mongoose.models.Report || mongoose.model('Report', reportSchema);
const MessageModel = mongoose.models.Message || mongoose.model('Message', messageSchema);
const UserModel = mongoose.models.User || mongoose.model('User', userSchema);
const AuditLogModel = mongoose.models.AuditLog || mongoose.model('AuditLog', auditLogSchema);
const CounselorFeedbackModel =
  mongoose.models.CounselorFeedback || mongoose.model('CounselorFeedback', counselorFeedbackSchema);

const ALLOWED_AI_ENGINES = ['CLOUD_GEMINI', 'LOCAL_FALLBACK', 'DEDUP_CACHE', 'LAYER1_GUARD'];

module.exports = {
  ALLOWED_GRADES,
  ALLOWED_RISK_LEVELS,
  ALLOWED_STATUSES,
  ALLOWED_AI_ENGINES,
  LEGACY_STATUS_MAP,
  SEALED_REASONS,
  ALLOWED_TIMEFRAMES,
  ALLOWED_USER_ROLES,
  ALLOWED_MESSAGE_ROLES,
  CROCKFORD_SAFE_ALPHABET,
  TOKEN_ID_REGEX,
  CASE_CODE_REGEX,
  TOKEN_HASH_REGEX,
  normalizeReportStatus,
  generateTokenId,
  generateCaseCode,
  ReportModel,
  MessageModel,
  UserModel,
  AuditLogModel,
  CounselorFeedbackModel,
};
