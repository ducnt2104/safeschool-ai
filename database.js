'use strict';

require('dotenv').config();

const mongoose = require('mongoose');
const {
  ALLOWED_GRADES,
  ALLOWED_RISK_LEVELS,
  ALLOWED_STATUSES,
  ALLOWED_USER_ROLES,
  ALLOWED_MESSAGE_ROLES,
  CASE_CODE_REGEX,
  TOKEN_HASH_REGEX,
  generateCaseCode,
  ReportModel,
  MessageModel,
  UserModel,
  AuditLogModel,
} = require('./src/db/models');
const {
  resolveDataEncryptionKey,
  encryptText,
  decryptText,
  encryptStringArray,
  decryptStringArray,
} = require('./src/services/cryptoVault');
const { hashPassword } = require('./src/services/auth');

function toIsoOrNull(val) {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  const parsed = new Date(val);
  return Number.isNaN(parsed.getTime()) ? String(val) : parsed.toISOString();
}

function encryptReportPayload(payload, caseCode, dek) {
  return {
    textContent: encryptText(payload.textContent || '', dek, caseCode),
    ocrText: encryptText(payload.ocrText || '', dek, caseCode),
    studentNote: encryptText(payload.studentNote || '', dek, caseCode),
    evidenceImage: payload.evidenceImage ? encryptText(payload.evidenceImage, dek, caseCode) : null,
    evidenceExcerpt: encryptText(payload.evidenceExcerpt || '', dek, caseCode),
    detectedSignals: encryptText(payload.detectedSignals || '', dek, caseCode),
    legalPsychImpact: encryptText(payload.legalPsychImpact || '', dek, caseCode),
    psychologicalFirstAid: encryptText(payload.psychologicalFirstAid || '', dek, caseCode),
    actionableSteps: encryptStringArray(
      Array.isArray(payload.actionableSteps) ? payload.actionableSteps : [],
      dek,
      caseCode
    ),
  };
}

function safeDecrypt(value, dek, aad) {
  if (!dek || value === null || value === undefined || value === '') return value;
  return decryptText(value, dek, aad);
}

function safeDecryptArray(arr, dek, aad) {
  if (!Array.isArray(arr)) return [];
  if (!dek) return arr;
  return decryptStringArray(arr, dek, aad);
}

function decryptInternalNotes(notes, dek, caseCode) {
  if (!Array.isArray(notes)) return [];
  return notes.map((n) => {
    const obj = typeof n?.toObject === 'function' ? n.toObject() : n;
    return {
      id: String(obj._id || obj.id),
      authorUsername: obj.authorUsername,
      authorName: obj.authorName,
      authorRole: obj.authorRole,
      content: safeDecrypt(obj.content || '', dek, caseCode),
      createdAt: toIsoOrNull(obj.createdAt),
    };
  });
}

function sanitizeRiskHistory(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.map((h) => {
    const obj = typeof h?.toObject === 'function' ? h.toObject() : h;
    return {
      id: String(obj._id || obj.id),
      fromLevel: Number(obj.fromLevel),
      toLevel: Number(obj.toLevel),
      reason: obj.reason || '',
      changedBy: obj.changedBy || '',
      changedAt: toIsoOrNull(obj.changedAt),
    };
  });
}

function sanitizeReport(
  doc,
  { includeImage = true, includeInternalNotes = true, dek = null } = {}
) {
  if (!doc) return null;
  const obj = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  const aad = obj.caseCode || '';

  const evidenceImageDecrypted =
    includeImage && obj.evidenceImage ? safeDecrypt(obj.evidenceImage, dek, aad) : null;

  const result = {
    caseCode: obj.caseCode,
    hasPin: Boolean(obj.hasPin || obj.pinHash),
    gradeLevel: obj.gradeLevel || 'ANONYMOUS',
    textContent: safeDecrypt(obj.textContent || '', dek, aad),
    ocrText: safeDecrypt(obj.ocrText || '', dek, aad),
    studentNote: safeDecrypt(obj.studentNote || '', dek, aad),
    hasImage: Boolean(obj.evidenceImage),
    evidenceImage: includeImage ? evidenceImageDecrypted : undefined,
    imageHash: obj.imageHash || null,
    imagePerceptualHash: obj.imagePerceptualHash || null,
    imagePhash: obj.imagePhash || null,
    authenticityScore:
      obj.authenticityScore !== undefined && obj.authenticityScore !== null
        ? Number(obj.authenticityScore)
        : 100,
    suspectedAiOrEdited: Boolean(obj.suspectedAiOrEdited),
    forensicsReasons: Array.isArray(obj.forensicsReasons) ? obj.forensicsReasons : [],
    contentHash: obj.contentHash || '',
    isDuplicate: Boolean(obj.isDuplicate),
    duplicateOfCaseCode: obj.duplicateOfCaseCode || null,
    duplicateReason: obj.duplicateReason || null,
    riskLevel: Number(obj.riskLevel),
    urgentAlert: Boolean(obj.urgentAlert || Number(obj.riskLevel) === 3),
    category: obj.category,
    confidenceScore: Number(obj.confidenceScore || 0),
    evidenceExcerpt: safeDecrypt(obj.evidenceExcerpt || '', dek, aad),
    detectedSignals: safeDecrypt(obj.detectedSignals || '', dek, aad),
    legalPsychImpact: safeDecrypt(obj.legalPsychImpact || '', dek, aad),
    psychologicalFirstAid: safeDecrypt(obj.psychologicalFirstAid || '', dek, aad),
    actionableSteps: safeDecryptArray(obj.actionableSteps, dek, aad),
    tags: Array.isArray(obj.tags) ? obj.tags : [],
    isChatLocked: Boolean(obj.isChatLocked),
    lockedBy: obj.lockedBy || null,
    lockedReason: obj.lockedReason || '',
    status: obj.status || 'pending',
    assignedCounselor: obj.assignedCounselor || null,
    assignedCounselorName: obj.assignedCounselorName || null,
    assignedAt: toIsoOrNull(obj.assignedAt),
    firstCounselorReplyAt: toIsoOrNull(obj.firstCounselorReplyAt),
    resolvedAt: toIsoOrNull(obj.resolvedAt),
    riskHistory: sanitizeRiskHistory(obj.riskHistory),
    createdAt: toIsoOrNull(obj.createdAt),
    updatedAt: toIsoOrNull(obj.updatedAt),
  };

  if (includeInternalNotes) {
    result.internalNotes = decryptInternalNotes(obj.internalNotes, dek, aad);
  }
  return result;
}

/**
 * Lọc nghiêm ngặt DTO trả cho Học sinh (tra cứu bằng Token):
 * TUYỆT ĐỐI KHÔNG trả tokenId, tokenHash, pinHash, internalNotes, assignedCounselor, riskHistory, forensicsReasons.
 */
function sanitizeReportForStudent(report) {
  if (!report) return null;
  return {
    caseCode: report.caseCode,
    hasPin: Boolean(report.hasPin),
    gradeLevel: report.gradeLevel || 'ANONYMOUS',
    textContent: report.textContent || '',
    ocrText: report.ocrText || '',
    studentNote: report.studentNote || '',
    hasImage: Boolean(report.hasImage || report.evidenceImage),
    evidenceImage: report.evidenceImage || null,
    isDuplicate: Boolean(report.isDuplicate),
    duplicateOfCaseCode: report.duplicateOfCaseCode || null,
    duplicateReason: report.duplicateReason || null,
    riskLevel: Number(report.riskLevel),
    urgentAlert: Boolean(report.urgentAlert || Number(report.riskLevel) === 3),
    category: report.category,
    confidenceScore: Number(report.confidenceScore || 0),
    evidenceExcerpt: report.evidenceExcerpt || '',
    detectedSignals: report.detectedSignals || '',
    legalPsychImpact: report.legalPsychImpact || '',
    psychologicalFirstAid: report.psychologicalFirstAid || '',
    actionableSteps: Array.isArray(report.actionableSteps) ? report.actionableSteps : [],
    tags: Array.isArray(report.tags) ? report.tags : [],
    isChatLocked: Boolean(report.isChatLocked),
    lockedReason: report.isChatLocked ? report.lockedReason || '' : '',
    status: report.status || 'pending',
    createdAt: report.createdAt,
    updatedAt: report.updatedAt,
  };
}

function sanitizeMessage(doc, { dek = null, caseCode = null } = {}) {
  if (!doc) return null;
  const obj = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  const aad = caseCode || obj.caseCode || '';
  return {
    id: String(obj._id || obj.id),
    caseCode: obj.caseCode,
    senderRole: obj.senderRole,
    senderLabel: obj.senderLabel || '',
    content: safeDecrypt(obj.content || '', dek, aad),
    createdAt: toIsoOrNull(obj.createdAt),
  };
}

function sanitizeUser(doc, { includePasswordHash = false } = {}) {
  if (!doc) return null;
  const obj = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  const safe = {
    id: String(obj._id || obj.id),
    username: obj.username,
    fullName: obj.fullName,
    role: obj.role,
    isActive: Boolean(obj.isActive),
    tokenVersion: Number(obj.tokenVersion || 0),
    mustChangePassword: Boolean(obj.mustChangePassword),
    failedLoginAttempts: Number(obj.failedLoginAttempts || 0),
    lockedUntil: toIsoOrNull(obj.lockedUntil),
    createdBy: obj.createdBy || 'SYSTEM',
    lastLogin: toIsoOrNull(obj.lastLogin),
    createdAt: toIsoOrNull(obj.createdAt),
    updatedAt: toIsoOrNull(obj.updatedAt),
  };
  if (includePasswordHash) {
    safe.passwordHash = obj.passwordHash;
  }
  return safe;
}

function sanitizeAuditLog(doc) {
  if (!doc) return null;
  const obj = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  return {
    id: String(obj._id || obj.id),
    actorId: obj.actorId || null,
    actorUsername: obj.actorUsername || 'SYSTEM',
    actorRole: obj.actorRole || 'SYSTEM',
    action: obj.action,
    targetCaseCode: obj.targetCaseCode || null,
    targetUsername: obj.targetUsername || null,
    metadata: obj.metadata && typeof obj.metadata === 'object' ? obj.metadata : {},
    createdAt: toIsoOrNull(obj.createdAt),
  };
}

function defaultLabelForRole(senderRole, explicitLabel) {
  if (explicitLabel && String(explicitLabel).trim()) return String(explicitLabel).trim();
  if (senderRole === 'STUDENT') return 'Học sinh (Ẩn danh)';
  if (senderRole === 'AI') return 'Trợ lý AI Sơ cứu 24/7';
  return 'Tổ Tư vấn Nhà trường';
}

function getUtcMondayKey(dateObj) {
  const d = new Date(Date.UTC(dateObj.getUTCFullYear(), dateObj.getUTCMonth(), dateObj.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() - (day - 1));
  return d.toISOString().slice(0, 10);
}

function getUtcMonthKey(dateObj) {
  return `${dateObj.getUTCFullYear()}-${String(dateObj.getUTCMonth() + 1).padStart(2, '0')}`;
}

function computeExpandedAnalyticsFromDocs(reportDocs, totalMessages, nowDate = new Date()) {
  const byStatus = { pending: 0, in_progress: 0, resolved: 0 };
  const byRisk = { 1: 0, 2: 0, 3: 0 };
  const catCounts = new Map();
  const tagCounts = new Map();
  let urgentActiveCount = 0;
  let duplicateCount = 0;
  let responseSumMs = 0;
  let responseCount = 0;

  // Khởi tạo 8 tuần gần nhất và 6 tháng gần nhất
  const weeklyMap = new Map();
  const mondayNow = new Date(`${getUtcMondayKey(nowDate)}T00:00:00.000Z`);
  for (let i = 7; i >= 0; i -= 1) {
    const wDate = new Date(mondayNow.getTime() - i * 7 * 24 * 3600 * 1000);
    const label = wDate.toISOString().slice(0, 10);
    weeklyMap.set(label, { label, count: 0, urgentCount: 0 });
  }

  const monthlyMap = new Map();
  for (let i = 5; i >= 0; i -= 1) {
    const mDate = new Date(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth() - i, 1));
    const label = getUtcMonthKey(mDate);
    monthlyMap.set(label, { label, count: 0, urgentCount: 0 });
  }

  for (const r of reportDocs) {
    if (Object.hasOwn(byStatus, r.status)) byStatus[r.status] += 1;
    const riskKey = String(r.riskLevel);
    if (Object.hasOwn(byRisk, riskKey)) byRisk[riskKey] += 1;
    if (r.category) {
      catCounts.set(r.category, (catCounts.get(r.category) || 0) + 1);
    }
    if (Array.isArray(r.tags)) {
      for (const tag of r.tags) {
        if (tag) tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
      }
    }
    if (Number(r.riskLevel) === 3 && r.status !== 'resolved') {
      urgentActiveCount += 1;
    }
    if (r.isDuplicate) duplicateCount += 1;

    if (r.firstCounselorReplyAt && r.createdAt) {
      const startMs = new Date(r.createdAt).getTime();
      const replyMs = new Date(r.firstCounselorReplyAt).getTime();
      if (Number.isFinite(startMs) && Number.isFinite(replyMs) && replyMs >= startMs) {
        responseSumMs += replyMs - startMs;
        responseCount += 1;
      }
    }

    if (r.createdAt) {
      const created = new Date(r.createdAt);
      if (!Number.isNaN(created.getTime())) {
        const wKey = getUtcMondayKey(created);
        if (weeklyMap.has(wKey)) {
          const wEntry = weeklyMap.get(wKey);
          wEntry.count += 1;
          if (Number(r.riskLevel) === 3) wEntry.urgentCount += 1;
        }
        const mKey = getUtcMonthKey(created);
        if (monthlyMap.has(mKey)) {
          const mEntry = monthlyMap.get(mKey);
          mEntry.count += 1;
          if (Number(r.riskLevel) === 3) mEntry.urgentCount += 1;
        }
      }
    }
  }

  const total = reportDocs.length;
  const byCategory = Array.from(catCounts.entries())
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));

  const byTag = Array.from(tagCounts.entries())
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));

  const resolvedRatePct = total > 0 ? Number(((byStatus.resolved / total) * 100).toFixed(1)) : 0;
  const avgResponseMinutes =
    responseCount > 0 ? Number((responseSumMs / responseCount / 60000).toFixed(1)) : 0;

  return {
    total,
    totalMessages: Number(totalMessages || 0),
    urgentActiveCount,
    duplicateCount,
    byStatus,
    byRisk,
    byCategory,
    byTag,
    resolvedRatePct,
    avgResponseMinutes,
    weeklyBuckets: Array.from(weeklyMap.values()),
    monthlyBuckets: Array.from(monthlyMap.values()),
  };
}

async function connectMongoDatabase(mongoUri, options = {}) {
  const uri = String(mongoUri || process.env.MONGODB_URI || '').trim();
  if (!uri) {
    throw new Error(
      '[MongoDB] Thiếu biến môi trường MONGODB_URI. Vui lòng cấu hình chuỗi kết nối MongoDB Atlas/Local trong .env.'
    );
  }

  const dek = resolveDataEncryptionKey(options.dataEncryptionKey);

  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: options.serverSelectionTimeoutMS || 8000,
    maxPoolSize: options.maxPoolSize || 10,
  });

  await Promise.all([
    ReportModel.createIndexes(),
    MessageModel.createIndexes(),
    UserModel.createIndexes(),
    AuditLogModel.createIndexes(),
  ]);

  async function createUniqueCaseCode() {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const candidate = generateCaseCode();
      const exists = await ReportModel.exists({ caseCode: candidate });
      if (!exists) return candidate;
    }
    throw new Error('Không thể cấp mã hồ sơ CASE duy nhất, vui lòng thử lại.');
  }

  const repo = {
    mode: 'mongodb',

    async ping() {
      if (mongoose.connection.readyState !== 1) return false;
      try {
        await mongoose.connection.db.admin().ping();
        return true;
      } catch {
        return false;
      }
    },

    async createReport(payload) {
      const tokenHash = String(payload.tokenHash || '').trim().toLowerCase();
      if (!TOKEN_HASH_REGEX.test(tokenHash)) {
        throw new Error('tokenHash không hợp lệ (yêu cầu 64 ký tự hex HMAC-SHA256).');
      }
      const riskLevel = Number(payload.riskLevel);
      if (!ALLOWED_RISK_LEVELS.includes(riskLevel)) {
        throw new Error('Cấp độ rủi ro không hợp lệ (chỉ chấp nhận 1, 2 hoặc 3).');
      }
      const validGrade = ALLOWED_GRADES.includes(payload.gradeLevel)
        ? payload.gradeLevel
        : 'ANONYMOUS';

      const caseCode = await createUniqueCaseCode();
      const encrypted = encryptReportPayload(payload, caseCode, dek);

      const doc = await ReportModel.create({
        caseCode,
        tokenHash,
        pinHash: payload.pinHash || null,
        hasPin: Boolean(payload.pinHash),
        gradeLevel: validGrade,
        ...encrypted,
        imageHash: payload.imageHash || null,
        imagePerceptualHash: payload.imagePerceptualHash || null,
        imagePhash: payload.imagePhash || null,
        authenticityScore: Math.max(
          0,
          Math.min(100, Math.round(Number(payload.authenticityScore ?? 100)))
        ),
        suspectedAiOrEdited: Boolean(payload.suspectedAiOrEdited),
        forensicsReasons: Array.isArray(payload.forensicsReasons)
          ? payload.forensicsReasons.slice(0, 20).map((r) => String(r))
          : [],
        contentHash: payload.contentHash || '',
        contentTokens: Array.isArray(payload.contentTokens) ? payload.contentTokens.slice(0, 300) : [],
        isDuplicate: Boolean(payload.isDuplicate),
        duplicateOfCaseCode: payload.duplicateOfCaseCode || null,
        duplicateReason: payload.duplicateReason || null,
        riskLevel,
        urgentAlert: riskLevel === 3,
        category: payload.category,
        confidenceScore: Math.round(Number(payload.confidenceScore || 85)),
        tags: Array.isArray(payload.tags) ? payload.tags : [],
        isChatLocked: false,
        status: 'pending',
      });

      const seedMessages = [];
      const initialStudentText = String(payload.studentNote || '').trim();
      if (initialStudentText) {
        seedMessages.push({
          caseCode,
          senderRole: 'STUDENT',
          senderLabel: 'Học sinh (Ẩn danh)',
          content: encryptText(initialStudentText, dek, caseCode),
        });
      }

      if (payload.psychologicalFirstAid && String(payload.psychologicalFirstAid).trim()) {
        seedMessages.push({
          caseCode,
          senderRole: 'AI',
          senderLabel: 'Trợ lý AI Sơ cứu 24/7',
          content: encryptText(String(payload.psychologicalFirstAid).trim(), dek, caseCode),
        });
      }

      if (seedMessages.length > 0) {
        await MessageModel.insertMany(seedMessages);
      }

      return sanitizeReport(doc, { dek });
    },

    async getReportByTokenHash(rawTokenHash, { includeMessages = true } = {}) {
      const tokenHash = String(rawTokenHash || '').trim().toLowerCase();
      if (!TOKEN_HASH_REGEX.test(tokenHash)) return null;
      const reportDoc = await ReportModel.findOne({ tokenHash }).lean();
      if (!reportDoc) return null;

      let messages = [];
      if (includeMessages) {
        const msgDocs = await MessageModel.find({ caseCode: reportDoc.caseCode })
          .sort({ createdAt: 1, _id: 1 })
          .lean();
        messages = msgDocs.map((m) => sanitizeMessage(m, { dek, caseCode: reportDoc.caseCode }));
      }
      return {
        report: sanitizeReport(reportDoc, { dek }),
        messages,
        pinHash: reportDoc.pinHash || null,
      };
    },

    async getReportByCaseCode(rawCaseCode, { includeMessages = true } = {}) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const reportDoc = await ReportModel.findOne({ caseCode }).lean();
      if (!reportDoc) return null;

      let messages = [];
      if (includeMessages) {
        const msgDocs = await MessageModel.find({ caseCode }).sort({ createdAt: 1, _id: 1 }).lean();
        messages = msgDocs.map((m) => sanitizeMessage(m, { dek, caseCode }));
      }
      return {
        report: sanitizeReport(reportDoc, { dek }),
        messages,
      };
    },

    async getReportWithMessages(rawCaseCode) {
      return repo.getReportByCaseCode(rawCaseCode, { includeMessages: true });
    },

    async _inspectRawReport(rawCaseCode) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      return ReportModel.findOne({ caseCode }).lean();
    },

    async _inspectRawMessages(rawCaseCode) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      return MessageModel.find({ caseCode }).sort({ createdAt: 1, _id: 1 }).lean();
    },

    async addMessage(rawCaseCode, senderRole, content, optionsArg = {}) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      if (!ALLOWED_MESSAGE_ROLES.includes(senderRole)) {
        throw new Error('Vai trò người gửi tin nhắn không hợp lệ.');
      }

      const report = await ReportModel.findOne({ caseCode });
      if (!report) return null;

      const trimmedContent = String(content || '').trim();
      const msgDoc = await MessageModel.create({
        caseCode,
        senderRole,
        senderLabel: defaultLabelForRole(senderRole, optionsArg.senderLabel),
        content: encryptText(trimmedContent, dek, caseCode),
      });

      const now = new Date();
      if (senderRole === 'COUNSELOR') {
        if (report.status === 'pending') {
          report.status = 'in_progress';
        }
        if (!report.assignedCounselor && optionsArg.counselorUsername) {
          report.assignedCounselor = optionsArg.counselorUsername;
          report.assignedCounselorName = optionsArg.counselorName || optionsArg.counselorUsername;
          report.assignedAt = now;
        }
        if (!report.firstCounselorReplyAt) {
          report.firstCounselorReplyAt = now;
        }
        await report.save();
      } else {
        await ReportModel.updateOne({ caseCode }, { $set: { updatedAt: now } });
      }

      const updatedReport = await ReportModel.findOne({ caseCode }).lean();
      return {
        message: sanitizeMessage(msgDoc, { dek, caseCode }),
        status: updatedReport.status,
        assignedCounselor: updatedReport.assignedCounselor || null,
        updatedAt: toIsoOrNull(updatedReport.updatedAt),
      };
    },

    async updateReportStatus(rawCaseCode, newStatus, counselorUsername = null, counselorName = null) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      if (!ALLOWED_STATUSES.includes(newStatus)) {
        throw new Error('Trạng thái xử lý không hợp lệ.');
      }
      const existing = await ReportModel.findOne({ caseCode });
      if (!existing) return null;

      existing.status = newStatus;
      if (counselorUsername && newStatus !== 'pending' && !existing.assignedCounselor) {
        existing.assignedCounselor = counselorUsername;
        existing.assignedCounselorName = counselorName || counselorUsername;
        existing.assignedAt = existing.assignedAt || new Date();
      }
      if (newStatus === 'resolved') {
        existing.resolvedAt = existing.resolvedAt || new Date();
      } else {
        existing.resolvedAt = null;
      }
      await existing.save();
      return sanitizeReport(existing, { dek });
    },

    async claimCase(rawCaseCode, { username, fullName } = {}) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const report = await ReportModel.findOne({ caseCode });
      if (!report) return null;

      if (report.assignedCounselor && report.assignedCounselor !== username) {
        const err = new Error('Hồ sơ này đã được tư vấn viên khác tiếp nhận xử lý.');
        err.status = 409;
        err.code = 'CASE_ALREADY_CLAIMED';
        throw err;
      }

      report.assignedCounselor = username;
      report.assignedCounselorName = fullName || username;
      report.assignedAt = report.assignedAt || new Date();
      if (report.status === 'pending') {
        report.status = 'in_progress';
      }
      await report.save();
      return sanitizeReport(report, { dek });
    },

    async assignCase(rawCaseCode, { counselorUsername, counselorName } = {}) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const report = await ReportModel.findOne({ caseCode });
      if (!report) return null;

      report.assignedCounselor = counselorUsername || null;
      report.assignedCounselorName = counselorName || counselorUsername || null;
      report.assignedAt = counselorUsername ? new Date() : null;
      if (counselorUsername && report.status === 'pending') {
        report.status = 'in_progress';
      }
      await report.save();
      return sanitizeReport(report, { dek });
    },

    async addInternalNote(rawCaseCode, { authorUsername, authorName, authorRole, content }) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const report = await ReportModel.findOne({ caseCode });
      if (!report) return null;

      const encryptedContent = encryptText(String(content || '').trim(), dek, caseCode);
      report.internalNotes.push({
        authorUsername,
        authorName,
        authorRole,
        content: encryptedContent,
        createdAt: new Date(),
      });
      await report.save();

      const sanitized = sanitizeReport(report, { dek });
      const latestNote = sanitized.internalNotes[sanitized.internalNotes.length - 1] || null;
      return {
        note: latestNote,
        internalNotes: sanitized.internalNotes,
        report: sanitized,
      };
    },

    async updateCaseRiskLevel(rawCaseCode, { riskLevel, reason, changedBy }) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const nextLevel = Number(riskLevel);
      if (!ALLOWED_RISK_LEVELS.includes(nextLevel)) {
        const err = new Error('Mức độ rủi ro không hợp lệ (chỉ chấp nhận 1, 2 hoặc 3).');
        err.status = 400;
        throw err;
      }

      const report = await ReportModel.findOne({ caseCode });
      if (!report) return null;

      const prevLevel = Number(report.riskLevel);
      report.riskHistory.push({
        fromLevel: prevLevel,
        toLevel: nextLevel,
        reason: String(reason || '').trim(),
        changedBy: String(changedBy || 'SYSTEM').trim(),
        changedAt: new Date(),
      });
      report.riskLevel = nextLevel;
      report.urgentAlert = nextLevel === 3;
      await report.save();
      return sanitizeReport(report, { dek });
    },

    async updateCaseTags(rawCaseCode, tags) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const uniqueTags = Array.from(
        new Set((Array.isArray(tags) ? tags : []).map((t) => String(t).trim()).filter(Boolean))
      );
      const updated = await ReportModel.findOneAndUpdate(
        { caseCode },
        { $set: { tags: uniqueTags } },
        { returnDocument: 'after' }
      ).lean();
      return updated ? sanitizeReport(updated, { dek }) : null;
    },

    async setCaseChatLock(rawCaseCode, { isChatLocked, lockedBy = null, lockedReason = '' } = {}) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const lockState = Boolean(isChatLocked);
      const updated = await ReportModel.findOneAndUpdate(
        { caseCode },
        {
          $set: {
            isChatLocked: lockState,
            lockedBy: lockState ? lockedBy : null,
            lockedReason: lockState ? String(lockedReason || '').trim() : '',
          },
        },
        { returnDocument: 'after' }
      ).lean();
      return updated ? sanitizeReport(updated, { dek }) : null;
    },

    async listReportsPrioritized({ status, riskLevel } = {}) {
      const match = {};
      if (status && ALLOWED_STATUSES.includes(String(status).toLowerCase())) {
        match.status = String(status).toLowerCase();
      }
      const parsedRisk = Number(riskLevel);
      if (ALLOWED_RISK_LEVELS.includes(parsedRisk)) {
        match.riskLevel = parsedRisk;
      }

      const rows = await ReportModel.aggregate([
        { $match: match },
        { $sort: { riskLevel: -1, createdAt: -1 } },
        {
          $lookup: {
            from: 'messages',
            let: { cc: '$caseCode' },
            pipeline: [
              { $match: { $expr: { $eq: ['$caseCode', '$$cc'] } } },
              { $sort: { createdAt: -1, _id: -1 } },
              { $project: { content: 1, createdAt: 1 } },
            ],
            as: 'msgs',
          },
        },
        {
          $project: {
            caseCode: 1,
            hasPin: 1,
            gradeLevel: 1,
            textContent: 1,
            ocrText: 1,
            studentNote: 1,
            hasImage: {
              $and: [{ $ne: ['$evidenceImage', null] }, { $ne: ['$evidenceImage', ''] }],
            },
            isDuplicate: 1,
            duplicateOfCaseCode: 1,
            duplicateReason: 1,
            imagePhash: 1,
            authenticityScore: 1,
            suspectedAiOrEdited: 1,
            forensicsReasons: 1,
            riskLevel: 1,
            urgentAlert: 1,
            category: 1,
            confidenceScore: 1,
            evidenceExcerpt: 1,
            detectedSignals: 1,
            legalPsychImpact: 1,
            tags: 1,
            isChatLocked: 1,
            lockedBy: 1,
            lockedReason: 1,
            status: 1,
            assignedCounselor: 1,
            assignedCounselorName: 1,
            assignedAt: 1,
            firstCounselorReplyAt: 1,
            resolvedAt: 1,
            createdAt: 1,
            updatedAt: 1,
            messageCount: { $size: '$msgs' },
            lastMessagePreview: { $ifNull: [{ $arrayElemAt: ['$msgs.content', 0] }, ''] },
          },
        },
      ]);

      return rows.map((row) => {
        const sanitized = sanitizeReport(row, {
          includeImage: false,
          includeInternalNotes: false,
          dek,
        });
        return {
          ...sanitized,
          hasImage: Boolean(row.hasImage),
          messageCount: Number(row.messageCount || 0),
          lastMessagePreview: row.lastMessagePreview
            ? safeDecrypt(row.lastMessagePreview, dek, row.caseCode)
            : '',
        };
      });
    },

    async findRecentForDeduplication(limit = 200) {
      const docs = await ReportModel.find(
        {},
        {
          caseCode: 1,
          textContent: 1,
          studentNote: 1,
          ocrText: 1,
          imageHash: 1,
          imagePerceptualHash: 1,
          imagePhash: 1,
          contentHash: 1,
          contentTokens: 1,
          riskLevel: 1,
          category: 1,
          confidenceScore: 1,
          evidenceExcerpt: 1,
          detectedSignals: 1,
          legalPsychImpact: 1,
          psychologicalFirstAid: 1,
          actionableSteps: 1,
        }
      )
        .sort({ createdAt: -1 })
        .limit(limit)
        .lean();

      return docs.map((d) => ({
        caseCode: d.caseCode,
        textContent: safeDecrypt(d.textContent || '', dek, d.caseCode),
        studentNote: safeDecrypt(d.studentNote || '', dek, d.caseCode),
        ocrText: safeDecrypt(d.ocrText || '', dek, d.caseCode),
        imageHash: d.imageHash || null,
        imagePerceptualHash: d.imagePerceptualHash || null,
        imagePhash: d.imagePhash || null,
        contentHash: d.contentHash || '',
        contentTokens: Array.isArray(d.contentTokens) ? d.contentTokens : [],
        riskLevel: Number(d.riskLevel),
        category: d.category,
        confidenceScore: Number(d.confidenceScore || 85),
        evidenceExcerpt: safeDecrypt(d.evidenceExcerpt || '', dek, d.caseCode),
        detectedSignals: safeDecrypt(d.detectedSignals || '', dek, d.caseCode),
        legalPsychImpact: safeDecrypt(d.legalPsychImpact || '', dek, d.caseCode),
        psychologicalFirstAid: safeDecrypt(d.psychologicalFirstAid || '', dek, d.caseCode),
        actionableSteps: safeDecryptArray(d.actionableSteps, dek, d.caseCode),
      }));
    },

    async getExpandedAnalytics() {
      const [docs, totalMessages] = await Promise.all([
        ReportModel.find(
          {},
          {
            status: 1,
            riskLevel: 1,
            category: 1,
            tags: 1,
            isDuplicate: 1,
            createdAt: 1,
            firstCounselorReplyAt: 1,
            resolvedAt: 1,
          }
        ).lean(),
        MessageModel.countDocuments(),
      ]);
      return computeExpandedAnalyticsFromDocs(docs, totalMessages);
    },

    async getAnalytics() {
      return repo.getExpandedAnalytics();
    },

    async getDashboardData({ status, riskLevel } = {}) {
      const [reports, analytics] = await Promise.all([
        repo.listReportsPrioritized({ status, riskLevel }),
        repo.getExpandedAnalytics(),
      ]);
      return { reports, analytics };
    },

    // ==================== USER & RBAC MANAGEMENT ====================
    async seedDefaultSuperAdmin({ username, password, fullName = 'Tổ trưởng Tổ tư vấn' } = {}) {
      const existingAdmin = await UserModel.findOne({ role: 'SUPER_ADMIN' }).lean();
      if (existingAdmin) {
        return { seeded: false, user: sanitizeUser(existingAdmin) };
      }
      const cleanUser = String(username || '').trim().toLowerCase();
      const cleanPass = String(password || '');
      if (!cleanUser || !cleanPass) {
        return { seeded: false, skippedReason: 'MISSING_DEFAULT_ADMIN_ENV' };
      }
      const passwordHash = await hashPassword(cleanPass);
      const created = await UserModel.create({
        username: cleanUser,
        passwordHash,
        fullName: String(fullName || 'Tổ trưởng Tổ tư vấn').trim(),
        role: 'SUPER_ADMIN',
        isActive: true,
        tokenVersion: 0,
        mustChangePassword: false,
        failedLoginAttempts: 0,
        lockedUntil: null,
        createdBy: 'SYSTEM',
      });
      return { seeded: true, user: sanitizeUser(created) };
    },

    async getUserByUsername(username) {
      const clean = String(username || '').trim().toLowerCase();
      if (!clean) return null;
      const doc = await UserModel.findOne({ username: clean }).lean();
      return doc ? sanitizeUser(doc, { includePasswordHash: true }) : null;
    },

    async getUserById(id) {
      if (!mongoose.Types.ObjectId.isValid(id)) return null;
      const doc = await UserModel.findById(id).lean();
      return doc ? sanitizeUser(doc) : null;
    },

    async listUsers() {
      const docs = await UserModel.find({}, { passwordHash: 0 })
        .sort({ role: -1, createdAt: 1 })
        .lean();
      return docs.map((d) => sanitizeUser(d));
    },

    async createUser({
      username,
      passwordHash,
      fullName,
      role = 'COUNSELOR',
      createdBy = 'SYSTEM',
      mustChangePassword = false,
    }) {
      const cleanUsername = String(username || '').trim().toLowerCase();
      if (!ALLOWED_USER_ROLES.includes(role)) {
        const err = new Error('Vai trò tài khoản không hợp lệ.');
        err.status = 400;
        throw err;
      }
      const exists = await UserModel.exists({ username: cleanUsername });
      if (exists) {
        const err = new Error('Tên đăng nhập đã tồn tại trong hệ thống.');
        err.status = 409;
        err.code = 'USERNAME_EXISTS';
        throw err;
      }
      try {
        const created = await UserModel.create({
          username: cleanUsername,
          passwordHash,
          fullName: String(fullName || '').trim(),
          role,
          isActive: true,
          tokenVersion: 0,
          mustChangePassword: Boolean(mustChangePassword),
          failedLoginAttempts: 0,
          lockedUntil: null,
          createdBy,
        });
        return sanitizeUser(created);
      } catch (err) {
        if (err?.code === 11000) {
          const dupErr = new Error('Tên đăng nhập đã tồn tại trong hệ thống.');
          dupErr.status = 409;
          dupErr.code = 'USERNAME_EXISTS';
          throw dupErr;
        }
        if (err?.name === 'ValidationError') {
          const valErr = new Error(err.message);
          valErr.status = 400;
          valErr.code = 'VALIDATION_ERROR';
          throw valErr;
        }
        throw err;
      }
    },

    async updateUser(id, updates = {}) {
      if (!mongoose.Types.ObjectId.isValid(id)) return null;
      const target = await UserModel.findById(id);
      if (!target) return null;

      if (updates.role !== undefined && !ALLOWED_USER_ROLES.includes(updates.role)) {
        const err = new Error('Vai trò không hợp lệ.');
        err.status = 400;
        throw err;
      }

      const willLoseActiveAdmin =
        target.role === 'SUPER_ADMIN' &&
        target.isActive &&
        (updates.isActive === false || (updates.role && updates.role !== 'SUPER_ADMIN'));

      if (willLoseActiveAdmin) {
        const otherActiveAdmins = await UserModel.countDocuments({
          _id: { $ne: target._id },
          role: 'SUPER_ADMIN',
          isActive: true,
        });
        if (otherActiveAdmins === 0) {
          const err = new Error(
            'Không thể khóa hoặc hạ quyền Tổ trưởng (SUPER_ADMIN) hoạt động cuối cùng.'
          );
          err.status = 400;
          err.code = 'LAST_ADMIN_PROTECTION';
          throw err;
        }
      }

      let shouldBumpTokenVersion = false;
      if (updates.fullName !== undefined) target.fullName = String(updates.fullName).trim();
      if (updates.role !== undefined && updates.role !== target.role) {
        target.role = updates.role;
        shouldBumpTokenVersion = true;
      }
      if (updates.isActive !== undefined) {
        const nextActive = Boolean(updates.isActive);
        if (!nextActive && target.isActive) shouldBumpTokenVersion = true;
        target.isActive = nextActive;
      }
      if (shouldBumpTokenVersion) {
        target.tokenVersion = Number(target.tokenVersion || 0) + 1;
      }
      try {
        await target.save();
      } catch (err) {
        if (err?.name === 'ValidationError') {
          const valErr = new Error(err.message);
          valErr.status = 400;
          valErr.code = 'VALIDATION_ERROR';
          throw valErr;
        }
        throw err;
      }
      return sanitizeUser(target);
    },

    async updateUserPassword(id, passwordHash, { mustChangePassword } = {}) {
      if (!mongoose.Types.ObjectId.isValid(id)) return null;
      const setObj = { passwordHash, failedLoginAttempts: 0, lockedUntil: null };
      if (mustChangePassword !== undefined) {
        setObj.mustChangePassword = Boolean(mustChangePassword);
      }
      const updated = await UserModel.findByIdAndUpdate(
        id,
        { $set: setObj, $inc: { tokenVersion: 1 } },
        { returnDocument: 'after' }
      ).lean();
      return updated ? sanitizeUser(updated) : null;
    },

    async changeUserPassword(id, passwordHash, { mustChangePassword = false } = {}) {
      return repo.updateUserPassword(id, passwordHash, { mustChangePassword });
    },

    async recordFailedLoginAttempt(
      username,
      { maxAttempts = 5, lockDurationMs = 15 * 60 * 1000 } = {}
    ) {
      const clean = String(username || '').trim().toLowerCase();
      if (!clean) return { found: false, locked: false, failedLoginAttempts: 0, lockedUntil: null };
      const user = await UserModel.findOne({ username: clean });
      if (!user) return { found: false, locked: false, failedLoginAttempts: 0, lockedUntil: null };

      const now = Date.now();
      if (user.lockedUntil && user.lockedUntil.getTime() <= now) {
        user.failedLoginAttempts = 0;
        user.lockedUntil = null;
      }
      user.failedLoginAttempts = Number(user.failedLoginAttempts || 0) + 1;
      let locked = false;
      if (user.failedLoginAttempts >= maxAttempts) {
        user.lockedUntil = new Date(now + lockDurationMs);
        locked = true;
      }
      await user.save();
      return {
        found: true,
        userId: String(user._id),
        role: user.role,
        locked,
        failedLoginAttempts: user.failedLoginAttempts,
        lockedUntil: toIsoOrNull(user.lockedUntil),
      };
    },

    async resetLoginFailures(id) {
      if (!mongoose.Types.ObjectId.isValid(id)) return;
      await UserModel.updateOne(
        { _id: id },
        { $set: { failedLoginAttempts: 0, lockedUntil: null } }
      );
    },

    async forceLogoutUser(id) {
      if (!mongoose.Types.ObjectId.isValid(id)) return null;
      const updated = await UserModel.findByIdAndUpdate(
        id,
        { $inc: { tokenVersion: 1 } },
        { returnDocument: 'after' }
      ).lean();
      return updated ? sanitizeUser(updated) : null;
    },

    async updateUserLastLogin(id) {
      if (!mongoose.Types.ObjectId.isValid(id)) return;
      await UserModel.updateOne(
        { _id: id },
        { $set: { lastLogin: new Date(), failedLoginAttempts: 0, lockedUntil: null } }
      );
    },

    async deleteUser(id) {
      if (!mongoose.Types.ObjectId.isValid(id)) return null;
      const target = await UserModel.findById(id);
      if (!target) return null;

      if (target.role === 'SUPER_ADMIN') {
        const otherAdmins = await UserModel.countDocuments({
          _id: { $ne: target._id },
          role: 'SUPER_ADMIN',
        });
        if (otherAdmins === 0) {
          const err = new Error('Không thể xóa tài khoản Tổ trưởng (SUPER_ADMIN) cuối cùng.');
          err.status = 400;
          err.code = 'LAST_ADMIN_PROTECTION';
          throw err;
        }
      }
      await UserModel.deleteOne({ _id: target._id });
      return sanitizeUser(target);
    },

    // ==================== IMMUTABLE AUDIT LOGS ====================
    async appendAuditLog({
      actorId = null,
      actorUsername = 'SYSTEM',
      actorRole = 'SYSTEM',
      action,
      targetCaseCode = null,
      targetUsername = null,
      metadata = {},
    }) {
      const created = await AuditLogModel.create({
        actorId: actorId ? String(actorId) : null,
        actorUsername: String(actorUsername || 'SYSTEM').trim(),
        actorRole: String(actorRole || 'SYSTEM').trim(),
        action: String(action || 'EVENT').trim().toUpperCase(),
        targetCaseCode: targetCaseCode ? String(targetCaseCode).trim().toUpperCase() : null,
        targetUsername: targetUsername ? String(targetUsername).trim().toLowerCase() : null,
        metadata: metadata && typeof metadata === 'object' ? metadata : {},
        createdAt: new Date(),
      });
      return sanitizeAuditLog(created);
    },

    async queryAuditLogs({ action, actorUsername, targetCaseCode, page = 1, limit = 30 } = {}) {
      const filter = {};
      if (action && String(action).trim()) {
        filter.action = String(action).trim().toUpperCase();
      }
      if (actorUsername && String(actorUsername).trim()) {
        filter.actorUsername = String(actorUsername).trim().toLowerCase();
      }
      if (targetCaseCode && String(targetCaseCode).trim()) {
        filter.targetCaseCode = String(targetCaseCode).trim().toUpperCase();
      }

      const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
      const safePage = Math.max(1, Number(page) || 1);
      const skip = (safePage - 1) * safeLimit;

      const [docs, total] = await Promise.all([
        AuditLogModel.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(safeLimit).lean(),
        AuditLogModel.countDocuments(filter),
      ]);

      return {
        logs: docs.map(sanitizeAuditLog),
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.max(1, Math.ceil(total / safeLimit)),
      };
    },

    async close() {
      await mongoose.disconnect();
    },
  };

  return repo;
}

/**
 * Kho lưu trữ in-memory phục vụ kiểm thử tự động offline:
 * - Xác thực nghiêm ngặt bằng Mongoose Schema thật (strict: true, ZERO plaintext tokenId)
 * - Mã hóa AES-256-GCM tại RAM hệt như MongoDB thật!
 */
function createMemoryDatabase(options = {}) {
  const dek = resolveDataEncryptionKey(options.dataEncryptionKey);
  const reports = new Map(); // caseCode -> raw doc
  const tokenHashIndex = new Map(); // tokenHash -> caseCode
  const messages = [];
  const users = new Map();
  const auditLogs = [];

  async function validateWithModel(ModelClass, payload) {
    const instance = new ModelClass(payload);
    try {
      await instance.validate();
    } catch (err) {
      const wrapped = new Error(err.message);
      wrapped.status = 400;
      throw wrapped;
    }
    return instance;
  }

  function nextCaseCode() {
    for (let i = 0; i < 16; i += 1) {
      const candidate = generateCaseCode();
      if (!reports.has(candidate)) return candidate;
    }
    throw new Error('Không thể cấp mã hồ sơ duy nhất.');
  }

  const memRepo = {
    mode: 'memory-mongoose-validated',

    async ping() {
      return true;
    },

    async createReport(payload) {
      const tokenHash = String(payload.tokenHash || '').trim().toLowerCase();
      if (!TOKEN_HASH_REGEX.test(tokenHash)) {
        const err = new Error('tokenHash không hợp lệ.');
        err.status = 400;
        throw err;
      }
      if (tokenHashIndex.has(tokenHash)) {
        const err = new Error('tokenHash bị trùng lặp.');
        err.status = 409;
        throw err;
      }

      const caseCode = nextCaseCode();
      const riskLevel = Number(payload.riskLevel);
      const now = new Date();
      const encrypted = encryptReportPayload(payload, caseCode, dek);

      const docData = {
        caseCode,
        tokenHash,
        pinHash: payload.pinHash || null,
        hasPin: Boolean(payload.pinHash),
        gradeLevel: ALLOWED_GRADES.includes(payload.gradeLevel) ? payload.gradeLevel : 'ANONYMOUS',
        ...encrypted,
        imageHash: payload.imageHash || null,
        imagePerceptualHash: payload.imagePerceptualHash || null,
        imagePhash: payload.imagePhash || null,
        authenticityScore: Math.max(
          0,
          Math.min(100, Math.round(Number(payload.authenticityScore ?? 100)))
        ),
        suspectedAiOrEdited: Boolean(payload.suspectedAiOrEdited),
        forensicsReasons: Array.isArray(payload.forensicsReasons)
          ? payload.forensicsReasons.slice(0, 20).map((r) => String(r))
          : [],
        contentHash: payload.contentHash || '',
        contentTokens: Array.isArray(payload.contentTokens) ? payload.contentTokens.slice(0, 300) : [],
        isDuplicate: Boolean(payload.isDuplicate),
        duplicateOfCaseCode: payload.duplicateOfCaseCode || null,
        duplicateReason: payload.duplicateReason || null,
        riskLevel,
        urgentAlert: riskLevel === 3,
        category: payload.category,
        confidenceScore: Math.round(Number(payload.confidenceScore || 85)),
        tags: Array.isArray(payload.tags) ? payload.tags : [],
        isChatLocked: false,
        lockedBy: null,
        lockedReason: '',
        status: 'pending',
        assignedCounselor: null,
        assignedCounselorName: null,
        assignedAt: null,
        firstCounselorReplyAt: null,
        resolvedAt: null,
        internalNotes: [],
        riskHistory: [],
        createdAt: now,
        updatedAt: now,
      };
      const validated = await validateWithModel(ReportModel, docData);
      const plainStored = validated.toObject({ depopulate: true });
      reports.set(caseCode, plainStored);
      tokenHashIndex.set(tokenHash, caseCode);

      const initialStudentText = String(payload.studentNote || '').trim();
      if (initialStudentText) {
        const mDoc = {
          _id: new mongoose.Types.ObjectId().toString(),
          caseCode,
          senderRole: 'STUDENT',
          senderLabel: 'Học sinh (Ẩn danh)',
          content: encryptText(initialStudentText, dek, caseCode),
          createdAt: new Date(now.getTime()),
        };
        await validateWithModel(MessageModel, mDoc);
        messages.push(mDoc);
      }

      if (payload.psychologicalFirstAid && String(payload.psychologicalFirstAid).trim()) {
        const aiMsg = {
          _id: new mongoose.Types.ObjectId().toString(),
          caseCode,
          senderRole: 'AI',
          senderLabel: 'Trợ lý AI Sơ cứu 24/7',
          content: encryptText(String(payload.psychologicalFirstAid).trim(), dek, caseCode),
          createdAt: new Date(now.getTime() + 1),
        };
        await validateWithModel(MessageModel, aiMsg);
        messages.push(aiMsg);
      }

      return sanitizeReport(plainStored, { dek });
    },

    async getReportByTokenHash(rawTokenHash, { includeMessages = true } = {}) {
      const tokenHash = String(rawTokenHash || '').trim().toLowerCase();
      if (!TOKEN_HASH_REGEX.test(tokenHash)) return null;
      const caseCode = tokenHashIndex.get(tokenHash);
      if (!caseCode) return null;
      const doc = reports.get(caseCode);
      if (!doc) return null;

      const thread = includeMessages
        ? messages
            .filter((m) => m.caseCode === caseCode)
            .sort((a, b) => a.createdAt - b.createdAt)
            .map((m) => sanitizeMessage(m, { dek, caseCode }))
        : [];
      return {
        report: sanitizeReport(doc, { dek }),
        messages: thread,
        pinHash: doc.pinHash || null,
      };
    },

    async getReportByCaseCode(rawCaseCode, { includeMessages = true } = {}) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const doc = reports.get(caseCode);
      if (!doc) return null;
      const thread = includeMessages
        ? messages
            .filter((m) => m.caseCode === caseCode)
            .sort((a, b) => a.createdAt - b.createdAt)
            .map((m) => sanitizeMessage(m, { dek, caseCode }))
        : [];
      return {
        report: sanitizeReport(doc, { dek }),
        messages: thread,
      };
    },

    async getReportWithMessages(rawCaseCode) {
      return memRepo.getReportByCaseCode(rawCaseCode, { includeMessages: true });
    },

    async _inspectRawReport(rawCaseCode) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      const doc = reports.get(caseCode);
      return doc ? JSON.parse(JSON.stringify(doc)) : null;
    },

    async _inspectRawMessages(rawCaseCode) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      return messages
        .filter((m) => m.caseCode === caseCode)
        .map((m) => JSON.parse(JSON.stringify(m)));
    },

    async addMessage(rawCaseCode, senderRole, content, optionsArg = {}) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      if (!ALLOWED_MESSAGE_ROLES.includes(senderRole)) {
        throw new Error('Vai trò tin nhắn không hợp lệ.');
      }
      const doc = reports.get(caseCode);
      if (!doc) return null;
      const now = new Date();
      const msg = {
        _id: new mongoose.Types.ObjectId().toString(),
        caseCode,
        senderRole,
        senderLabel: defaultLabelForRole(senderRole, optionsArg.senderLabel),
        content: encryptText(String(content || '').trim(), dek, caseCode),
        createdAt: now,
      };
      await validateWithModel(MessageModel, msg);
      messages.push(msg);

      if (senderRole === 'COUNSELOR') {
        if (doc.status === 'pending') {
          doc.status = 'in_progress';
        }
        if (!doc.assignedCounselor && optionsArg.counselorUsername) {
          doc.assignedCounselor = optionsArg.counselorUsername;
          doc.assignedCounselorName = optionsArg.counselorName || optionsArg.counselorUsername;
          doc.assignedAt = now;
        }
        if (!doc.firstCounselorReplyAt) {
          doc.firstCounselorReplyAt = now;
        }
      }
      doc.updatedAt = now;

      return {
        message: sanitizeMessage(msg, { dek, caseCode }),
        status: doc.status,
        assignedCounselor: doc.assignedCounselor,
        updatedAt: doc.updatedAt.toISOString(),
      };
    },

    async updateReportStatus(rawCaseCode, newStatus, counselorUsername = null, counselorName = null) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      if (!ALLOWED_STATUSES.includes(newStatus)) {
        throw new Error('Trạng thái không hợp lệ.');
      }
      const doc = reports.get(caseCode);
      if (!doc) return null;
      const now = new Date();
      doc.status = newStatus;
      if (counselorUsername && newStatus !== 'pending' && !doc.assignedCounselor) {
        doc.assignedCounselor = counselorUsername;
        doc.assignedCounselorName = counselorName || counselorUsername;
        doc.assignedAt = doc.assignedAt || now;
      }
      doc.resolvedAt = newStatus === 'resolved' ? doc.resolvedAt || now : null;
      doc.updatedAt = now;
      return sanitizeReport(doc, { dek });
    },

    async claimCase(rawCaseCode, { username, fullName } = {}) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const doc = reports.get(caseCode);
      if (!doc) return null;

      if (doc.assignedCounselor && doc.assignedCounselor !== username) {
        const err = new Error('Hồ sơ này đã được tư vấn viên khác tiếp nhận xử lý.');
        err.status = 409;
        err.code = 'CASE_ALREADY_CLAIMED';
        throw err;
      }

      const now = new Date();
      doc.assignedCounselor = username;
      doc.assignedCounselorName = fullName || username;
      doc.assignedAt = doc.assignedAt || now;
      if (doc.status === 'pending') {
        doc.status = 'in_progress';
      }
      doc.updatedAt = now;
      return sanitizeReport(doc, { dek });
    },

    async assignCase(rawCaseCode, { counselorUsername, counselorName } = {}) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const doc = reports.get(caseCode);
      if (!doc) return null;

      const now = new Date();
      doc.assignedCounselor = counselorUsername || null;
      doc.assignedCounselorName = counselorName || counselorUsername || null;
      doc.assignedAt = counselorUsername ? now : null;
      if (counselorUsername && doc.status === 'pending') {
        doc.status = 'in_progress';
      }
      doc.updatedAt = now;
      return sanitizeReport(doc, { dek });
    },

    async addInternalNote(rawCaseCode, { authorUsername, authorName, authorRole, content }) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const doc = reports.get(caseCode);
      if (!doc) return null;

      const now = new Date();
      const note = {
        _id: new mongoose.Types.ObjectId().toString(),
        authorUsername,
        authorName,
        authorRole,
        content: encryptText(String(content || '').trim(), dek, caseCode),
        createdAt: now,
      };
      doc.internalNotes.push(note);
      doc.updatedAt = now;
      await validateWithModel(ReportModel, doc);

      const sanitized = sanitizeReport(doc, { dek });
      const latestNote = sanitized.internalNotes[sanitized.internalNotes.length - 1] || null;
      return {
        note: latestNote,
        internalNotes: sanitized.internalNotes,
        report: sanitized,
      };
    },

    async updateCaseRiskLevel(rawCaseCode, { riskLevel, reason, changedBy }) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const nextLevel = Number(riskLevel);
      if (!ALLOWED_RISK_LEVELS.includes(nextLevel)) {
        const err = new Error('Mức độ rủi ro không hợp lệ (chỉ chấp nhận 1, 2 hoặc 3).');
        err.status = 400;
        throw err;
      }
      const doc = reports.get(caseCode);
      if (!doc) return null;

      const now = new Date();
      doc.riskHistory.push({
        _id: new mongoose.Types.ObjectId().toString(),
        fromLevel: Number(doc.riskLevel),
        toLevel: nextLevel,
        reason: String(reason || '').trim(),
        changedBy: String(changedBy || 'SYSTEM').trim(),
        changedAt: now,
      });
      doc.riskLevel = nextLevel;
      doc.urgentAlert = nextLevel === 3;
      doc.updatedAt = now;
      await validateWithModel(ReportModel, doc);
      return sanitizeReport(doc, { dek });
    },

    async updateCaseTags(rawCaseCode, tags) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const doc = reports.get(caseCode);
      if (!doc) return null;
      doc.tags = Array.from(
        new Set((Array.isArray(tags) ? tags : []).map((t) => String(t).trim()).filter(Boolean))
      );
      doc.updatedAt = new Date();
      return sanitizeReport(doc, { dek });
    },

    async setCaseChatLock(rawCaseCode, { isChatLocked, lockedBy = null, lockedReason = '' } = {}) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const doc = reports.get(caseCode);
      if (!doc) return null;
      const lockState = Boolean(isChatLocked);
      doc.isChatLocked = lockState;
      doc.lockedBy = lockState ? lockedBy : null;
      doc.lockedReason = lockState ? String(lockedReason || '').trim() : '';
      doc.updatedAt = new Date();
      return sanitizeReport(doc, { dek });
    },

    async listReportsPrioritized({ status, riskLevel } = {}) {
      const parsedRisk = Number(riskLevel);
      const validStatus =
        status && ALLOWED_STATUSES.includes(String(status).toLowerCase())
          ? String(status).toLowerCase()
          : null;
      const validRisk = ALLOWED_RISK_LEVELS.includes(parsedRisk) ? parsedRisk : null;

      return Array.from(reports.values())
        .filter((r) => (!validStatus || r.status === validStatus) && (!validRisk || r.riskLevel === validRisk))
        .sort((a, b) => {
          if (b.riskLevel !== a.riskLevel) return b.riskLevel - a.riskLevel;
          return b.createdAt - a.createdAt;
        })
        .map((r) => {
          const thread = messages.filter((m) => m.caseCode === r.caseCode);
          const lastMsg = thread[thread.length - 1];
          return {
            ...sanitizeReport(r, { includeImage: false, includeInternalNotes: false, dek }),
            messageCount: thread.length,
            lastMessagePreview: lastMsg ? safeDecrypt(lastMsg.content, dek, r.caseCode) : '',
          };
        });
    },

    async findRecentForDeduplication(limit = 200) {
      return Array.from(reports.values())
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, limit)
        .map((d) => ({
          caseCode: d.caseCode,
          textContent: safeDecrypt(d.textContent || '', dek, d.caseCode),
          studentNote: safeDecrypt(d.studentNote || '', dek, d.caseCode),
          ocrText: safeDecrypt(d.ocrText || '', dek, d.caseCode),
          imageHash: d.imageHash || null,
          imagePerceptualHash: d.imagePerceptualHash || null,
          imagePhash: d.imagePhash || null,
          contentHash: d.contentHash || '',
          contentTokens: Array.isArray(d.contentTokens) ? d.contentTokens : [],
          riskLevel: Number(d.riskLevel),
          category: d.category,
          confidenceScore: Number(d.confidenceScore || 85),
          evidenceExcerpt: safeDecrypt(d.evidenceExcerpt || '', dek, d.caseCode),
          detectedSignals: safeDecrypt(d.detectedSignals || '', dek, d.caseCode),
          legalPsychImpact: safeDecrypt(d.legalPsychImpact || '', dek, d.caseCode),
          psychologicalFirstAid: safeDecrypt(d.psychologicalFirstAid || '', dek, d.caseCode),
          actionableSteps: safeDecryptArray(d.actionableSteps, dek, d.caseCode),
        }));
    },

    async getExpandedAnalytics() {
      return computeExpandedAnalyticsFromDocs(Array.from(reports.values()), messages.length);
    },

    async getAnalytics() {
      return memRepo.getExpandedAnalytics();
    },

    async getDashboardData({ status, riskLevel } = {}) {
      const [dashReports, analytics] = await Promise.all([
        memRepo.listReportsPrioritized({ status, riskLevel }),
        memRepo.getExpandedAnalytics(),
      ]);
      return { reports: dashReports, analytics };
    },

    async seedDefaultSuperAdmin({ username, password, fullName = 'Tổ trưởng Tổ tư vấn' } = {}) {
      for (const u of users.values()) {
        if (u.role === 'SUPER_ADMIN') {
          return { seeded: false, user: sanitizeUser(u) };
        }
      }
      const cleanUser = String(username || '').trim().toLowerCase();
      const cleanPass = String(password || '');
      if (!cleanUser || !cleanPass) {
        return { seeded: false, skippedReason: 'MISSING_DEFAULT_ADMIN_ENV' };
      }
      const passwordHash = await hashPassword(cleanPass);
      const created = await memRepo.createUser({
        username: cleanUser,
        passwordHash,
        fullName,
        role: 'SUPER_ADMIN',
        createdBy: 'SYSTEM',
        mustChangePassword: false,
      });
      return { seeded: true, user: created };
    },

    async getUserByUsername(username) {
      const clean = String(username || '').trim().toLowerCase();
      for (const u of users.values()) {
        if (u.username === clean) return sanitizeUser(u, { includePasswordHash: true });
      }
      return null;
    },

    async getUserById(id) {
      const u = users.get(String(id));
      return u ? sanitizeUser(u) : null;
    },

    async listUsers() {
      return Array.from(users.values())
        .sort((a, b) => b.role.localeCompare(a.role) || a.createdAt - b.createdAt)
        .map((u) => sanitizeUser(u));
    },

    async createUser({
      username,
      passwordHash,
      fullName,
      role = 'COUNSELOR',
      createdBy = 'SYSTEM',
      mustChangePassword = false,
    }) {
      const cleanUsername = String(username || '').trim().toLowerCase();
      for (const u of users.values()) {
        if (u.username === cleanUsername) {
          const err = new Error('Tên đăng nhập đã tồn tại trong hệ thống.');
          err.status = 409;
          err.code = 'USERNAME_EXISTS';
          throw err;
        }
      }
      const now = new Date();
      const id = new mongoose.Types.ObjectId().toString();
      const userData = {
        _id: id,
        username: cleanUsername,
        passwordHash,
        fullName: String(fullName || '').trim(),
        role,
        isActive: true,
        tokenVersion: 0,
        mustChangePassword: Boolean(mustChangePassword),
        failedLoginAttempts: 0,
        lockedUntil: null,
        createdBy,
        lastLogin: null,
        createdAt: now,
        updatedAt: now,
      };
      await validateWithModel(UserModel, userData);
      users.set(id, userData);
      return sanitizeUser(userData);
    },

    async updateUser(id, updates = {}) {
      const u = users.get(String(id));
      if (!u) return null;

      if (updates.role !== undefined && !ALLOWED_USER_ROLES.includes(updates.role)) {
        const err = new Error('Vai trò không hợp lệ.');
        err.status = 400;
        throw err;
      }

      const willLoseActiveAdmin =
        u.role === 'SUPER_ADMIN' &&
        u.isActive &&
        (updates.isActive === false || (updates.role && updates.role !== 'SUPER_ADMIN'));

      if (willLoseActiveAdmin) {
        const otherActive = Array.from(users.values()).filter(
          (other) => other._id !== u._id && other.role === 'SUPER_ADMIN' && other.isActive
        );
        if (otherActive.length === 0) {
          const err = new Error(
            'Không thể khóa hoặc hạ quyền Tổ trưởng (SUPER_ADMIN) hoạt động cuối cùng.'
          );
          err.status = 400;
          err.code = 'LAST_ADMIN_PROTECTION';
          throw err;
        }
      }

      let shouldBumpVersion = false;
      if (updates.fullName !== undefined) u.fullName = String(updates.fullName).trim();
      if (updates.role !== undefined && updates.role !== u.role) {
        u.role = updates.role;
        shouldBumpVersion = true;
      }
      if (updates.isActive !== undefined) {
        const nextActive = Boolean(updates.isActive);
        if (!nextActive && u.isActive) shouldBumpVersion = true;
        u.isActive = nextActive;
      }
      if (shouldBumpVersion) {
        u.tokenVersion = Number(u.tokenVersion || 0) + 1;
      }
      u.updatedAt = new Date();
      await validateWithModel(UserModel, u);
      return sanitizeUser(u);
    },

    async updateUserPassword(id, passwordHash, { mustChangePassword } = {}) {
      const u = users.get(String(id));
      if (!u) return null;
      u.passwordHash = passwordHash;
      if (mustChangePassword !== undefined) {
        u.mustChangePassword = Boolean(mustChangePassword);
      }
      u.tokenVersion = Number(u.tokenVersion || 0) + 1;
      u.failedLoginAttempts = 0;
      u.lockedUntil = null;
      u.updatedAt = new Date();
      return sanitizeUser(u);
    },

    async changeUserPassword(id, passwordHash, { mustChangePassword = false } = {}) {
      return memRepo.updateUserPassword(id, passwordHash, { mustChangePassword });
    },

    async recordFailedLoginAttempt(
      username,
      { maxAttempts = 5, lockDurationMs = 15 * 60 * 1000 } = {}
    ) {
      const clean = String(username || '').trim().toLowerCase();
      let target = null;
      for (const u of users.values()) {
        if (u.username === clean) {
          target = u;
          break;
        }
      }
      if (!target) {
        return { found: false, locked: false, failedLoginAttempts: 0, lockedUntil: null };
      }
      const now = Date.now();
      if (target.lockedUntil && target.lockedUntil.getTime() <= now) {
        target.failedLoginAttempts = 0;
        target.lockedUntil = null;
      }
      target.failedLoginAttempts = Number(target.failedLoginAttempts || 0) + 1;
      let locked = false;
      if (target.failedLoginAttempts >= maxAttempts) {
        target.lockedUntil = new Date(now + lockDurationMs);
        locked = true;
      }
      target.updatedAt = new Date();
      return {
        found: true,
        userId: String(target._id),
        role: target.role,
        locked,
        failedLoginAttempts: target.failedLoginAttempts,
        lockedUntil: toIsoOrNull(target.lockedUntil),
      };
    },

    async resetLoginFailures(id) {
      const u = users.get(String(id));
      if (u) {
        u.failedLoginAttempts = 0;
        u.lockedUntil = null;
      }
    },

    async forceLogoutUser(id) {
      const u = users.get(String(id));
      if (!u) return null;
      u.tokenVersion = Number(u.tokenVersion || 0) + 1;
      u.updatedAt = new Date();
      return sanitizeUser(u);
    },

    async updateUserLastLogin(id) {
      const u = users.get(String(id));
      if (u) {
        u.lastLogin = new Date();
        u.failedLoginAttempts = 0;
        u.lockedUntil = null;
      }
    },

    async deleteUser(id) {
      const u = users.get(String(id));
      if (!u) return null;
      if (u.role === 'SUPER_ADMIN') {
        const otherAdmins = Array.from(users.values()).filter(
          (other) => other._id !== u._id && other.role === 'SUPER_ADMIN'
        );
        if (otherAdmins.length === 0) {
          const err = new Error('Không thể xóa tài khoản Tổ trưởng (SUPER_ADMIN) cuối cùng.');
          err.status = 400;
          err.code = 'LAST_ADMIN_PROTECTION';
          throw err;
        }
      }
      users.delete(String(id));
      return sanitizeUser(u);
    },

    async appendAuditLog({
      actorId = null,
      actorUsername = 'SYSTEM',
      actorRole = 'SYSTEM',
      action,
      targetCaseCode = null,
      targetUsername = null,
      metadata = {},
    }) {
      const entry = {
        _id: new mongoose.Types.ObjectId().toString(),
        actorId: actorId ? String(actorId) : null,
        actorUsername: String(actorUsername || 'SYSTEM').trim(),
        actorRole: String(actorRole || 'SYSTEM').trim(),
        action: String(action || 'EVENT').trim().toUpperCase(),
        targetCaseCode: targetCaseCode ? String(targetCaseCode).trim().toUpperCase() : null,
        targetUsername: targetUsername ? String(targetUsername).trim().toLowerCase() : null,
        metadata: metadata && typeof metadata === 'object' ? { ...metadata } : {},
        createdAt: new Date(),
      };
      await validateWithModel(AuditLogModel, entry);
      auditLogs.push(entry);
      return sanitizeAuditLog(entry);
    },

    async queryAuditLogs({ action, actorUsername, targetCaseCode, page = 1, limit = 30 } = {}) {
      const cleanAction = action ? String(action).trim().toUpperCase() : null;
      const cleanActor = actorUsername ? String(actorUsername).trim().toLowerCase() : null;
      const cleanCase = targetCaseCode ? String(targetCaseCode).trim().toUpperCase() : null;

      const filtered = auditLogs
        .filter((log) => {
          if (cleanAction && log.action !== cleanAction) return false;
          if (cleanActor && log.actorUsername.toLowerCase() !== cleanActor) return false;
          if (cleanCase && log.targetCaseCode !== cleanCase) return false;
          return true;
        })
        .sort((a, b) => b.createdAt - a.createdAt);

      const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
      const safePage = Math.max(1, Number(page) || 1);
      const start = (safePage - 1) * safeLimit;
      return {
        logs: filtered.slice(start, start + safeLimit).map(sanitizeAuditLog),
        total: filtered.length,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.max(1, Math.ceil(filtered.length / safeLimit)),
      };
    },

    async close() {
      reports.clear();
      tokenHashIndex.clear();
      messages.length = 0;
      users.clear();
      auditLogs.length = 0;
    },
  };

  return memRepo;
}

if (require.main === module) {
  (async () => {
    const uri = process.argv[2] || process.env.MONGODB_URI;
    const store = await connectMongoDatabase(uri);
    try {
      const seedRes = await store.seedDefaultSuperAdmin({
        username: process.env.DEFAULT_ADMIN_USER,
        password: process.env.DEFAULT_ADMIN_PASS,
      });
      const analytics = await store.getAnalytics();
      console.log(
        '[MongoDB] Kết nối & đồng bộ chỉ mục thành công (reports, messages, users, audit_logs).'
      );
      console.log(
        `[MongoDB] Dữ liệu hiện có: reports=${analytics.total}, messages=${analytics.totalMessages}`
      );
      if (seedRes.seeded) {
        console.log(`[MongoDB] Đã khởi tạo tài khoản SUPER_ADMIN mặc định: ${seedRes.user.username}`);
      } else if (seedRes.user) {
        console.log(`[MongoDB] Đã tồn tại SUPER_ADMIN: ${seedRes.user.username}`);
      } else {
        console.log(
          '[MongoDB] Lưu ý: Chưa cấu hình DEFAULT_ADMIN_USER / DEFAULT_ADMIN_PASS nên chưa seed SUPER_ADMIN.'
        );
      }
    } finally {
      await store.close();
    }
  })().catch((err) => {
    console.error('[MongoDB] Lỗi khởi tạo:', err.message);
    process.exit(1);
  });
}

module.exports = {
  connectMongoDatabase,
  createMemoryDatabase,
  sanitizeReport,
  sanitizeReportForStudent,
  sanitizeMessage,
  sanitizeUser,
  sanitizeAuditLog,
};
