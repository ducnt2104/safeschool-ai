'use strict';

const crypto = require('node:crypto');
const mongoose = require('mongoose');

const ALLOWED_GRADES = ['10', '11', '12', 'ANONYMOUS'];
const ALLOWED_RISK_LEVELS = [1, 2, 3];
const ALLOWED_STATUSES = ['pending', 'in_progress', 'resolved'];
const ALLOWED_USER_ROLES = ['SUPER_ADMIN', 'COUNSELOR'];
const ALLOWED_MESSAGE_ROLES = ['STUDENT', 'AI', 'COUNSELOR'];
const TOKEN_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const TOKEN_ID_REGEX = /^SH-[A-Z0-9]{6,10}$/;

function generateTokenId(length = 8) {
  const bytes = crypto.randomBytes(length);
  let suffix = '';
  for (let i = 0; i < length; i += 1) {
    suffix += TOKEN_ALPHABET[bytes[i] % TOKEN_ALPHABET.length];
  }
  return `SH-${suffix}`;
}

/**
 * Collection: reports
 * Tuyệt đối KHÔNG lưu IP, User-Agent, họ tên thật, SĐT hay bất kỳ dữ liệu định danh học sinh nào (Zero-Identity).
 */
const reportSchema = new mongoose.Schema(
  {
    tokenId: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
      match: TOKEN_ID_REGEX,
    },
    gradeLevel: {
      type: String,
      enum: ALLOWED_GRADES,
      default: 'ANONYMOUS',
    },
    textContent: {
      type: String,
      default: '',
      maxlength: 6000,
    },
    ocrText: {
      type: String,
      default: '',
      maxlength: 12000,
    },
    studentNote: {
      type: String,
      default: '',
      maxlength: 2000,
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
    duplicateOfTokenId: {
      type: String,
      default: null,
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
      maxlength: 600,
    },
    detectedSignals: {
      type: String,
      default: '',
      maxlength: 2000,
    },
    legalPsychImpact: {
      type: String,
      default: '',
      maxlength: 1200,
    },
    psychologicalFirstAid: {
      type: String,
      default: '',
      maxlength: 2500,
    },
    actionableSteps: {
      type: [String],
      default: [],
    },
    status: {
      type: String,
      enum: ALLOWED_STATUSES,
      default: 'pending',
      index: true,
    },
    assignedCounselor: {
      type: String,
      default: null,
      trim: true,
    },
  },
  {
    collection: 'reports',
    timestamps: true,
    strict: true,
    versionKey: false,
  }
);

reportSchema.index({ riskLevel: -1, createdAt: -1 });
reportSchema.index({ status: 1, riskLevel: -1, createdAt: -1 });
reportSchema.index({ createdAt: -1 });

/**
 * Collection: messages
 * Lịch sử chat 2 chiều ẩn danh gắn với tokenId (STUDENT | AI | COUNSELOR).
 */
const messageSchema = new mongoose.Schema(
  {
    tokenId: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      index: true,
      match: TOKEN_ID_REGEX,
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
      maxlength: 4000,
    },
  },
  {
    collection: 'messages',
    timestamps: true,
    strict: true,
    versionKey: false,
  }
);

messageSchema.index({ tokenId: 1, createdAt: 1 });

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

const ReportModel = mongoose.models.Report || mongoose.model('Report', reportSchema);
const MessageModel = mongoose.models.Message || mongoose.model('Message', messageSchema);
const UserModel = mongoose.models.User || mongoose.model('User', userSchema);

module.exports = {
  ALLOWED_GRADES,
  ALLOWED_RISK_LEVELS,
  ALLOWED_STATUSES,
  ALLOWED_USER_ROLES,
  ALLOWED_MESSAGE_ROLES,
  TOKEN_ID_REGEX,
  generateTokenId,
  ReportModel,
  MessageModel,
  UserModel,
};
