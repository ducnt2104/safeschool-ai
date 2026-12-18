'use strict';

require('dotenv').config();

const mongoose = require('mongoose');
const {
  ALLOWED_GRADES,
  ALLOWED_RISK_LEVELS,
  ALLOWED_STATUSES,
  ALLOWED_AI_ENGINES,
  SEALED_REASONS,
  ALLOWED_TIMEFRAMES,
  ALLOWED_USER_ROLES,
  ALLOWED_MESSAGE_ROLES,
  CASE_CODE_REGEX,
  TOKEN_HASH_REGEX,
  normalizeReportStatus,
  generateCaseCode,
  ReportModel,
  MessageModel,
  UserModel,
  AuditLogModel,
  CounselorFeedbackModel,
} = require('./src/db/models');
const {
  resolveDataEncryptionKey,
  resolveTokenPepper,
  encryptText,
  decryptText,
  encryptStringArray,
  decryptStringArray,
  computeEvidenceIntegrityHash,
  verifyEvidenceIntegrityHash,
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

function sanitizeStatusHistory(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.map((h) => {
    const obj = typeof h?.toObject === 'function' ? h.toObject() : h;
    return {
      id: String(obj._id || obj.id || ''),
      from: obj.from ? normalizeReportStatus(obj.from, { allowLegacy: true }) || obj.from : null,
      to: normalizeReportStatus(obj.to, { allowLegacy: true }) || obj.to,
      changedBy: obj.changedBy || '',
      reason: obj.reason || '',
      at: toIsoOrNull(obj.at),
    };
  });
}

function assertReportEditable(doc, { allowAdminDelete = false } = {}) {
  const normStatus = normalizeReportStatus(doc.status, { allowLegacy: true }) || 'NEW';
  if (doc.isSealedEvidence || normStatus === 'SEALED_ARCHIVE') {
    const err = new Error('Hồ sơ đã được niêm phong bằng chứng (Read-Only Sealed Evidence).');
    err.status = 403;
    err.code = 'SEALED_EVIDENCE_READ_ONLY';
    throw err;
  }
  if (!allowAdminDelete && normStatus === 'DELETED') {
    const err = new Error('Hồ sơ đã bị xóa mềm, không thể chỉnh sửa.');
    err.status = 403;
    err.code = 'CASE_DELETED_READ_ONLY';
    throw err;
  }
}

function resolveTimeframeCutoff(timeframe, nowDate = new Date()) {
  const tf = ALLOWED_TIMEFRAMES.includes(timeframe) ? timeframe : 'all';
  const dayMs = 24 * 3600 * 1000;
  if (tf === 'week') return new Date(nowDate.getTime() - 7 * dayMs);
  if (tf === 'month') return new Date(nowDate.getTime() - 30 * dayMs);
  if (tf === 'semester') return new Date(nowDate.getTime() - 120 * dayMs);
  return null;
}

const BAYESIAN_PRIOR_WEIGHT_M = 5;
const BAYESIAN_PRIOR_MEAN_OFFSET = 3.8;
const BAYESIAN_PRIOR_COUNT_OFFSET = 3;

function computeLeaderboardFromData({
  usersList = [],
  reportDocs = [],
  feedbackDocs = [],
  timeframe = 'all',
  viewerRole = 'COUNSELOR',
  viewerUsername = null,
  dek = null,
  nowDate = new Date(),
}) {
  const safeTimeframe = ALLOWED_TIMEFRAMES.includes(timeframe) ? timeframe : 'all';
  const cutoff = resolveTimeframeCutoff(safeTimeframe, nowDate);
  const inTimeframe = (dateVal) => {
    if (!cutoff) return true;
    if (!dateVal) return false;
    const ms = new Date(dateVal).getTime();
    return Number.isFinite(ms) && ms >= cutoff.getTime();
  };

  const counselorMap = new Map();
  const ensureCounselor = (username, fullName = null, role = 'COUNSELOR', id = null) => {
    const clean = String(username || '').trim().toLowerCase();
    if (!clean) return null;
    if (!counselorMap.has(clean)) {
      counselorMap.set(clean, {
        counselorId: id ? String(id) : null,
        username: clean,
        fullName: fullName || clean,
        role,
        resolvedCount: 0,
        feedbackCount: 0,
        ratingSum: 0,
        speedSum: 0,
        empathySum: 0,
        helpfulnessSum: 0,
        satisfiedCount: 0,
        responseSumMinutes: 0,
        responseCount: 0,
        feedbackItems: [],
      });
    } else {
      const entry = counselorMap.get(clean);
      if (id && !entry.counselorId) entry.counselorId = String(id);
      if (fullName && entry.fullName === clean) entry.fullName = fullName;
    }
    return counselorMap.get(clean);
  };

  for (const u of usersList) {
    if (u.isActive !== false) {
      ensureCounselor(u.username, u.fullName, u.role, u.id || u._id);
    }
  }

  const reportByCaseCode = new Map();
  for (const r of reportDocs) {
    reportByCaseCode.set(r.caseCode, r);
    const normStatus = normalizeReportStatus(r.status, { allowLegacy: true }) || 'NEW';
    const isCompleted =
      normStatus === 'RESOLVED' ||
      normStatus === 'SEALED_ARCHIVE' ||
      r.sealedReason === 'STUDENT_RATED_AND_CLOSED';
    if (isCompleted && r.assignedCounselor) {
      const completionDate = r.resolvedAt || r.sealedAt || r.updatedAt || r.createdAt;
      if (inTimeframe(completionDate)) {
        const entry = ensureCounselor(r.assignedCounselor, r.assignedCounselorName);
        if (entry) {
          entry.resolvedCount += 1;
        }
      }
    }
  }

  const filteredFeedbacks = feedbackDocs.filter((f) => inTimeframe(f.createdAt));
  let globalRatingSum = 0;
  let globalRatingCount = 0;
  let globalSatisfiedCount = 0;

  const recentFeedbacks = [];
  const isSuperAdmin = viewerRole === 'SUPER_ADMIN';
  const cleanViewer = String(viewerUsername || '').trim().toLowerCase();

  for (const f of filteredFeedbacks) {
    const ratingVal = Number(f.rating || 0);
    globalRatingSum += ratingVal;
    globalRatingCount += 1;
    if (ratingVal >= 4) globalSatisfiedCount += 1;

    const assignedKey = f.counselorUsername
      ? String(f.counselorUsername).trim().toLowerCase()
      : 'unassigned';
    const entry =
      assignedKey !== 'unassigned'
        ? ensureCounselor(assignedKey, f.counselorName, 'COUNSELOR', f.counselorId)
        : null;

    const speed = Number(f.criteria?.speed || ratingVal || 5);
    const empathy = Number(f.criteria?.empathy || ratingVal || 5);
    const helpfulness = Number(f.criteria?.helpfulness || ratingVal || 5);
    const respMins =
      f.responseTimeMinutes !== null && f.responseTimeMinutes !== undefined
        ? Number(f.responseTimeMinutes)
        : null;

    if (entry) {
      entry.feedbackCount += 1;
      entry.ratingSum += ratingVal;
      entry.speedSum += speed;
      entry.empathySum += empathy;
      entry.helpfulnessSum += helpfulness;
      if (ratingVal >= 4) entry.satisfiedCount += 1;
      if (respMins !== null && Number.isFinite(respMins)) {
        entry.responseSumMinutes += respMins;
        entry.responseCount += 1;
      }
    } else if (f.counselorId) {
      // Fallback matching by userId if username missing
      for (const cEntry of counselorMap.values()) {
        if (cEntry.counselorId === String(f.counselorId)) {
          cEntry.feedbackCount += 1;
          cEntry.ratingSum += ratingVal;
          cEntry.speedSum += speed;
          cEntry.empathySum += empathy;
          cEntry.helpfulnessSum += helpfulness;
          if (ratingVal >= 4) cEntry.satisfiedCount += 1;
          if (respMins !== null && Number.isFinite(respMins)) {
            cEntry.responseSumMinutes += respMins;
            cEntry.responseCount += 1;
          }
          break;
        }
      }
    }

    const canSeeComment = isSuperAdmin || (cleanViewer && assignedKey === cleanViewer);
    const decryptedComment =
      canSeeComment && f.commentEncrypted
        ? safeDecrypt(f.commentEncrypted, dek, f.caseCode)
        : '';

    const fbItem = {
      id: String(f._id || f.id || ''),
      caseCode: f.caseCode,
      counselorId: f.counselorId || null,
      counselorUsername: assignedKey !== 'unassigned' ? assignedKey : null,
      counselorName: entry?.fullName || f.counselorName || 'Tổ tư vấn',
      rating: ratingVal,
      criteria: { speed, empathy, helpfulness },
      comment: decryptedComment,
      commentRedacted: !canSeeComment,
      responseTimeMinutes: respMins,
      createdAt: toIsoOrNull(f.createdAt),
    };

    if (canSeeComment) {
      recentFeedbacks.push(fbItem);
      if (entry && decryptedComment) {
        entry.feedbackItems.push(fbItem);
      }
    }
  }

  // Fallback SLA response time from handled reports if feedback lacked responseTimeMinutes
  for (const r of reportDocs) {
    if (!r.assignedCounselor || !r.firstCounselorReplyAt || !r.createdAt) continue;
    const entry = counselorMap.get(String(r.assignedCounselor).trim().toLowerCase());
    if (!entry || entry.responseCount > 0) continue;
    if (!inTimeframe(r.firstCounselorReplyAt)) continue;
    const diffMins =
      (new Date(r.firstCounselorReplyAt).getTime() - new Date(r.createdAt).getTime()) / 60000;
    if (Number.isFinite(diffMins) && diffMins >= 0) {
      entry.responseSumMinutes += diffMins;
      entry.responseCount += 1;
    }
  }

  const rawMeanC = globalRatingCount > 0 ? globalRatingSum / globalRatingCount : 4.0;
  // Bayesian damped global mean so extreme high scores don't invert ordering on small samples
  const effectiveGlobalMeanC =
    globalRatingCount > 0
      ? (globalRatingSum + BAYESIAN_PRIOR_COUNT_OFFSET * BAYESIAN_PRIOR_MEAN_OFFSET) /
        (globalRatingCount + BAYESIAN_PRIOR_COUNT_OFFSET)
      : 4.0;

  const ranked = Array.from(counselorMap.values())
    .map((entry) => {
      const v = entry.feedbackCount;
      const rAvg = v > 0 ? entry.ratingSum / v : 0;
      const bayesianScore =
        v > 0
          ? (v / (v + BAYESIAN_PRIOR_WEIGHT_M)) * rAvg +
            (BAYESIAN_PRIOR_WEIGHT_M / (v + BAYESIAN_PRIOR_WEIGHT_M)) * effectiveGlobalMeanC
          : 0;
      const avgResponseMinutes =
        entry.responseCount > 0
          ? Number((entry.responseSumMinutes / entry.responseCount).toFixed(1))
          : 0;
      const satisfactionRatePct =
        v > 0 ? Number(((entry.satisfiedCount / v) * 100).toFixed(1)) : 0;

      return {
        counselorId: entry.counselorId,
        username: entry.username,
        fullName: entry.fullName,
        role: entry.role,
        resolvedCount: entry.resolvedCount,
        feedbackCount: v,
        avgRating: Number(rAvg.toFixed(2)),
        bayesianScore: Number(bayesianScore.toFixed(3)),
        avgResponseMinutes,
        satisfactionRatePct,
        criteriaAvg: {
          speed: v > 0 ? Number((entry.speedSum / v).toFixed(2)) : 0,
          empathy: v > 0 ? Number((entry.empathySum / v).toFixed(2)) : 0,
          helpfulness: v > 0 ? Number((entry.helpfulnessSum / v).toFixed(2)) : 0,
        },
        recentComments: entry.feedbackItems
          .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
          .slice(0, 5),
      };
    })
    .sort((a, b) => {
      const aHasFb = a.feedbackCount > 0 ? 1 : 0;
      const bHasFb = b.feedbackCount > 0 ? 1 : 0;
      if (bHasFb !== aHasFb) return bHasFb - aHasFb;
      if (b.bayesianScore !== a.bayesianScore) return b.bayesianScore - a.bayesianScore;
      if (b.resolvedCount !== a.resolvedCount) return b.resolvedCount - a.resolvedCount;
      if (a.avgResponseMinutes !== b.avgResponseMinutes) {
        return a.avgResponseMinutes - b.avgResponseMinutes;
      }
      return a.username.localeCompare(b.username);
    })
    .map((item, idx) => ({
      rank: idx + 1,
      ...item,
    }));

  recentFeedbacks.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  return {
    timeframe: safeTimeframe,
    leaderboard: ranked,
    recentFeedbacks,
    meta: {
      priorWeightM: BAYESIAN_PRIOR_WEIGHT_M,
      rawGlobalMeanC: Number(rawMeanC.toFixed(3)),
      effectiveGlobalMeanC: Number(effectiveGlobalMeanC.toFixed(3)),
      totalFeedbacks: globalRatingCount,
      overallSatisfactionPct:
        globalRatingCount > 0
          ? Number(((globalSatisfiedCount / globalRatingCount) * 100).toFixed(1))
          : 0,
    },
  };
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
    aiEngine: ALLOWED_AI_ENGINES.includes(obj.aiEngine) ? obj.aiEngine : 'CLOUD_GEMINI',
    evidenceExcerpt: safeDecrypt(obj.evidenceExcerpt || '', dek, aad),
    detectedSignals: safeDecrypt(obj.detectedSignals || '', dek, aad),
    legalPsychImpact: safeDecrypt(obj.legalPsychImpact || '', dek, aad),
    psychologicalFirstAid: safeDecrypt(obj.psychologicalFirstAid || '', dek, aad),
    actionableSteps: safeDecryptArray(obj.actionableSteps, dek, aad),
    tags: Array.isArray(obj.tags) ? obj.tags : [],
    isChatLocked: Boolean(obj.isChatLocked),
    lockedBy: obj.lockedBy || null,
    lockedReason: obj.lockedReason || '',
    status: normalizeReportStatus(obj.status, { allowLegacy: true }) || 'NEW',
    statusHistory: sanitizeStatusHistory(obj.statusHistory),
    assignedCounselor: obj.assignedCounselor || null,
    assignedCounselorName: obj.assignedCounselorName || null,
    assignedAt: toIsoOrNull(obj.assignedAt),
    firstCounselorReplyAt: toIsoOrNull(obj.firstCounselorReplyAt),
    resolvedAt: toIsoOrNull(obj.resolvedAt),
    riskHistory: sanitizeRiskHistory(obj.riskHistory),
    isPublicLookupRevoked: Boolean(obj.isPublicLookupRevoked),
    revokedAt: toIsoOrNull(obj.revokedAt),
    isSealedEvidence: Boolean(obj.isSealedEvidence),
    sealedAt: toIsoOrNull(obj.sealedAt),
    sealedReason: obj.sealedReason || null,
    evidenceIntegrityHash: obj.evidenceIntegrityHash || null,
    deleteProposed: Boolean(obj.deleteProposed),
    deleteProposedBy: obj.deleteProposedBy || null,
    deleteProposedReason: obj.deleteProposedReason || '',
    deleteProposedAt: toIsoOrNull(obj.deleteProposedAt),
    deletedAt: toIsoOrNull(obj.deletedAt),
    deletedBy: obj.deletedBy || null,
    deletedReason: obj.deletedReason || '',
    studentRated: Boolean(obj.studentRated),
    ratingScore:
      obj.ratingScore !== undefined && obj.ratingScore !== null ? Number(obj.ratingScore) : null,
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
 * TUYỆT ĐỐI KHÔNG trả tokenId, tokenHash, pinHash, internalNotes, assignedCounselor, riskHistory, forensicsReasons,
 * evidenceIntegrityHash, deleteProposed*, hay username tư vấn viên.
 */
function sanitizeReportForStudent(report) {
  if (!report) return null;
  const safeTimeline = Array.isArray(report.statusHistory)
    ? report.statusHistory.map((h) => ({
        from: h.from || null,
        to: h.to,
        actorLabel:
          h.changedBy === 'STUDENT'
            ? 'Học sinh'
            : h.changedBy === 'SYSTEM'
              ? 'Hệ thống'
              : 'Tổ tư vấn',
        at: h.at,
      }))
    : [];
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
    status: normalizeReportStatus(report.status, { allowLegacy: true }) || 'NEW',
    statusHistory: safeTimeline,
    studentRated: Boolean(report.studentRated),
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
  const byStatus = {
    NEW: 0,
    IN_PROGRESS: 0,
    WAITING_STUDENT: 0,
    RESOLVED: 0,
    SEALED_ARCHIVE: 0,
    DELETED: 0,
  };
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
    const normStatus = normalizeReportStatus(r.status, { allowLegacy: true }) || 'NEW';
    if (Object.hasOwn(byStatus, normStatus)) byStatus[normStatus] += 1;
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
    if (
      Number(r.riskLevel) === 3 &&
      !['RESOLVED', 'SEALED_ARCHIVE', 'DELETED'].includes(normStatus)
    ) {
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

  const nonDeletedTotal = Math.max(0, total - byStatus.DELETED);
  const completedCount = byStatus.RESOLVED + byStatus.SEALED_ARCHIVE;
  const resolvedRatePct =
    nonDeletedTotal > 0 ? Number(((completedCount / nonDeletedTotal) * 100).toFixed(1)) : 0;
  const avgResponseMinutes =
    responseCount > 0 ? Number((responseSumMs / responseCount / 60000).toFixed(1)) : 0;

  return {
    total,
    activeTotal: Math.max(0, total - byStatus.SEALED_ARCHIVE - byStatus.DELETED),
    sealedCount: byStatus.SEALED_ARCHIVE,
    deletedCount: byStatus.DELETED,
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

const INVALID_MONGO_DB_NAME_REGEX = /[/\\. "$*<>:|?\0]/;

function stripWrappingQuotes(value) {
  let out = String(value || '').trim();
  while (
    out.length >= 2 &&
    ((out.startsWith('"') && out.endsWith('"')) || (out.startsWith("'") && out.endsWith("'")))
  ) {
    out = out.slice(1, -1).trim();
  }
  return out;
}

function sanitizeMongoDbName(rawDbName, sourceLabel = 'database') {
  const raw = stripWrappingQuotes(rawDbName);
  if (!raw) return '';
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // Giữ nguyên chuỗi gốc để bước kiểm tra ký tự báo lỗi rõ ràng
  }
  const cleaned = decoded.replace(/^[\s/]+|[\s/]+$/g, '');
  if (!cleaned) return '';
  if (INVALID_MONGO_DB_NAME_REGEX.test(cleaned) || Buffer.byteLength(cleaned, 'utf8') >= 64) {
    throw new Error(
      `[MongoDB] Tên ${sourceLabel} không hợp lệ ("${cleaned}"). Tên database MongoDB phải dưới 64 bytes và không chứa khoảng trắng hay ký tự / \\ . " $ * < > : | ?.`
    );
  }
  return cleaned;
}

/**
 * Chuẩn hóa MONGODB_URI trước khi kết nối Mongoose/MongoClient.
 * Xử lý triệt để lỗi phổ biến khi cấu hình Render/Atlas bị dư dấu "/" (vd: .mongodb.net//safeschool_ai),
 * dấu "/" cuối tên DB, %2F ở đầu/cuối, hoặc bọc dấu nháy / tiền tố MONGODB_URI=.
 */
function normalizeMongoConnectionConfig(rawUri, options = {}) {
  const rawTrimmed = String(rawUri || '').trim();
  let cleaned = stripWrappingQuotes(rawTrimmed);
  const envAssignMatch = /^MONGODB_URI\s*=\s*(.+)$/i.exec(cleaned);
  if (envAssignMatch && /^["']?mongodb(?:\+srv)?:\/\//i.test(envAssignMatch[1].trim())) {
    cleaned = stripWrappingQuotes(envAssignMatch[1]);
  }
  if (!cleaned) {
    throw new Error(
      '[MongoDB] Thiếu biến môi trường MONGODB_URI. Vui lòng cấu hình chuỗi kết nối MongoDB Atlas/Local trong .env.'
    );
  }

  const schemeMatch = /^(mongodb(?:\+srv)?:\/\/)/i.exec(cleaned);
  if (!schemeMatch) {
    throw new Error(
      '[MongoDB] MONGODB_URI không hợp lệ: chuỗi kết nối phải bắt đầu bằng "mongodb://" hoặc "mongodb+srv://".'
    );
  }

  const scheme = schemeMatch[1].toLowerCase();
  const rest = cleaned.slice(schemeMatch[0].length);
  let authorityEnd = rest.length;
  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest[i];
    if (ch === '/' || ch === '?' || ch === '#') {
      authorityEnd = i;
      break;
    }
  }

  const authority = rest.slice(0, authorityEnd);
  if (!authority) {
    throw new Error('[MongoDB] MONGODB_URI thiếu thông tin host kết nối.');
  }
  const afterAuthority = rest.slice(authorityEnd);

  let normalizedAfterAuthority = afterAuthority;
  let uriDbName = '';

  if (afterAuthority.startsWith('/')) {
    let suffixStart = afterAuthority.length;
    for (let i = 1; i < afterAuthority.length; i += 1) {
      const ch = afterAuthority[i];
      if (ch === '?' || ch === '#') {
        suffixStart = i;
        break;
      }
    }
    const rawPath = afterAuthority.slice(0, suffixStart);
    const suffix = afterAuthority.slice(suffixStart);
    uriDbName = sanitizeMongoDbName(rawPath, 'database trong MONGODB_URI');
    const normalizedPath = uriDbName ? `/${encodeURIComponent(uriDbName)}` : '/';
    normalizedAfterAuthority = `${normalizedPath}${suffix}`;
  }

  const explicitDbRaw =
    options.dbName !== undefined && options.dbName !== null
      ? options.dbName
      : process.env.MONGODB_DB_NAME;
  const explicitDbName = sanitizeMongoDbName(explicitDbRaw, 'MONGODB_DB_NAME');
  const uri = `${scheme}${authority}${normalizedAfterAuthority}`;
  const effectiveDbName = explicitDbName || uriDbName || '';

  return {
    uri,
    dbName: effectiveDbName || undefined,
    uriDbName: uriDbName || undefined,
    explicitDbName: explicitDbName || undefined,
    normalized: uri !== rawTrimmed,
  };
}

async function connectMongoDatabase(mongoUri, options = {}) {
  const candidateUri =
    mongoUri !== undefined && mongoUri !== null && String(mongoUri).trim() !== ''
      ? mongoUri
      : process.env.MONGODB_URI;
  const mongoConfig = normalizeMongoConnectionConfig(candidateUri, options);
  if (mongoConfig.normalized) {
    console.warn(
      `[MongoDB] Đã tự động chuẩn hóa đường dẫn database trong MONGODB_URI (db="${mongoConfig.uriDbName || mongoConfig.dbName || 'default'}") để tránh lỗi namespace.`
    );
  }

  const dek = resolveDataEncryptionKey(options.dataEncryptionKey);
  const pepper = resolveTokenPepper(options.tokenPepper);

  const connectOptions = {
    serverSelectionTimeoutMS: options.serverSelectionTimeoutMS || 8000,
    maxPoolSize: options.maxPoolSize || 10,
  };
  if (mongoConfig.explicitDbName) {
    connectOptions.dbName = mongoConfig.explicitDbName;
  }

  await mongoose.connect(mongoConfig.uri, connectOptions);

  // 1) Dọn các index cũ không có partialFilterExpression (tokenId_1, tokenHash_1, caseCode_1)
  // để tránh lỗi E11000 { caseCode: null } hoặc { tokenHash: null } từ dữ liệu/schema phiên bản cũ.
  async function dropLegacyReportIndexes() {
    const isNamespaceMissing = (err) =>
      err && (err.code === 26 || err.codeName === 'NamespaceNotFound');

    try {
      const existingIndexes = await ReportModel.collection.indexes();
      for (const idx of existingIndexes) {
        if (!idx || !idx.name || idx.name === '_id_') continue;
        const keys = Object.keys(idx.key || {});
        const isSingleCaseCode = keys.length === 1 && idx.key.caseCode === 1;
        const isSingleTokenHash = keys.length === 1 && idx.key.tokenHash === 1;
        const isLegacyTokenId = idx.key && idx.key.tokenId === 1;
        if (
          isLegacyTokenId ||
          ((isSingleCaseCode || isSingleTokenHash) && !idx.partialFilterExpression)
        ) {
          await ReportModel.collection.dropIndex(idx.name).catch(() => {});
        }
      }
    } catch (err) {
      if (!isNamespaceMissing(err)) {
        console.warn('[MongoDB Migration] Cảnh báo khi kiểm tra index reports cũ:', err?.message || err);
      }
    }

    try {
      const fbIndexes = await CounselorFeedbackModel.collection.indexes();
      for (const idx of fbIndexes) {
        if (!idx || !idx.name || idx.name === '_id_') continue;
        const keys = Object.keys(idx.key || {});
        if (keys.length === 1 && idx.key.caseCode === 1 && !idx.partialFilterExpression) {
          await CounselorFeedbackModel.collection.dropIndex(idx.name).catch(() => {});
        }
      }
    } catch (err) {
      if (!isNamespaceMissing(err)) {
        console.warn(
          '[MongoDB Migration] Cảnh báo khi kiểm tra index feedbacks cũ:',
          err?.message || err
        );
      }
    }
  }

  // 2) Cấp caseCode hợp lệ & chuẩn hóa status cho các bản ghi legacy trước khi tạo unique index
  async function migrateLegacyReportDocuments() {
    try {
      const legacyDocs = await ReportModel.collection
        .find(
          { $or: [{ caseCode: null }, { caseCode: '' }, { caseCode: { $exists: false } }] },
          { projection: { _id: 1, createdAt: 1, status: 1 } }
        )
        .toArray();

      for (const doc of legacyDocs) {
        const dt = doc.createdAt ? new Date(doc.createdAt) : new Date();
        const year = Number.isNaN(dt.getTime()) ? new Date().getUTCFullYear() : dt.getUTCFullYear();
        let assignedCode = generateCaseCode(year);
        for (let attempt = 0; attempt < 8; attempt += 1) {
          const dup = await ReportModel.collection.findOne(
            { caseCode: assignedCode },
            { projection: { _id: 1 } }
          );
          if (!dup) break;
          assignedCode = generateCaseCode(year);
        }
        const nextStatus = doc.status
          ? normalizeReportStatus(doc.status, { allowLegacy: true }) || 'NEW'
          : 'NEW';
        await ReportModel.collection.updateOne(
          { _id: doc._id },
          { $set: { caseCode: assignedCode, status: nextStatus } }
        );
      }

      await Promise.all([
        ReportModel.updateMany({ status: 'pending' }, { $set: { status: 'NEW' } }),
        ReportModel.updateMany({ status: 'in_progress' }, { $set: { status: 'IN_PROGRESS' } }),
        ReportModel.updateMany({ status: 'resolved' }, { $set: { status: 'RESOLVED' } }),
      ]);
    } catch (err) {
      console.warn('[MongoDB Migration] Cảnh báo khi chuẩn hóa dữ liệu cũ:', err?.message || err);
    }
  }

  await dropLegacyReportIndexes();
  await migrateLegacyReportDocuments();

  async function ensureModelIndexes() {
    await Promise.all([
      ReportModel.createIndexes(),
      MessageModel.createIndexes(),
      UserModel.createIndexes(),
      AuditLogModel.createIndexes(),
      CounselorFeedbackModel.createIndexes(),
    ]);
  }

  try {
    await ensureModelIndexes();
  } catch (indexErr) {
    // Tự động dọn & tạo lại nếu có IndexOptionsConflict trên DB đã tồn tại từ bản cũ
    if (indexErr && (indexErr.code === 85 || indexErr.code === 86 || indexErr.code === 11000)) {
      await dropLegacyReportIndexes();
      await migrateLegacyReportDocuments();
      await ensureModelIndexes();
    } else {
      throw indexErr;
    }
  }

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
        aiEngine: ALLOWED_AI_ENGINES.includes(payload.aiEngine) ? payload.aiEngine : 'CLOUD_GEMINI',
        tags: Array.isArray(payload.tags) ? payload.tags : [],
        isChatLocked: false,
        status: 'NEW',
        statusHistory: [
          {
            from: null,
            to: 'NEW',
            changedBy: 'STUDENT',
            reason: 'Tiếp nhận báo cáo ban đầu',
            at: new Date(),
          },
        ],
        isPublicLookupRevoked: false,
        isSealedEvidence: false,
        deleteProposed: false,
        studentRated: false,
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
      const normStatus = normalizeReportStatus(reportDoc.status, { allowLegacy: true }) || 'NEW';
      if (
        reportDoc.isPublicLookupRevoked ||
        reportDoc.isSealedEvidence ||
        normStatus === 'SEALED_ARCHIVE' ||
        normStatus === 'DELETED'
      ) {
        return null;
      }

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
      assertReportEditable(report);

      const trimmedContent = String(content || '').trim();
      const msgDoc = await MessageModel.create({
        caseCode,
        senderRole,
        senderLabel: defaultLabelForRole(senderRole, optionsArg.senderLabel),
        content: encryptText(trimmedContent, dek, caseCode),
      });

      const now = new Date();
      const currentStatus = normalizeReportStatus(report.status, { allowLegacy: true }) || 'NEW';
      if (senderRole === 'COUNSELOR') {
        if (optionsArg.markWaitingStudent && currentStatus !== 'RESOLVED') {
          if (currentStatus !== 'WAITING_STUDENT') {
            report.statusHistory.push({
              from: currentStatus,
              to: 'WAITING_STUDENT',
              changedBy: optionsArg.counselorUsername || 'COUNSELOR',
              reason: 'Tư vấn viên đã phản hồi, chờ học sinh trả lời',
              at: now,
            });
          }
          report.status = 'WAITING_STUDENT';
        } else if (currentStatus === 'NEW') {
          report.status = 'IN_PROGRESS';
          report.statusHistory.push({
            from: 'NEW',
            to: 'IN_PROGRESS',
            changedBy: optionsArg.counselorUsername || 'COUNSELOR',
            reason: 'Tư vấn viên phản hồi hỗ trợ',
            at: now,
          });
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
      } else if (senderRole === 'STUDENT' && currentStatus === 'WAITING_STUDENT') {
        report.status = 'IN_PROGRESS';
        report.statusHistory.push({
          from: 'WAITING_STUDENT',
          to: 'IN_PROGRESS',
          changedBy: 'STUDENT',
          reason: 'Học sinh đã gửi phản hồi mới',
          at: now,
        });
        await report.save();
      } else {
        await ReportModel.updateOne({ caseCode }, { $set: { updatedAt: now } });
      }

      const updatedReport = await ReportModel.findOne({ caseCode }).lean();
      return {
        message: sanitizeMessage(msgDoc, { dek, caseCode }),
        status: normalizeReportStatus(updatedReport.status, { allowLegacy: true }) || 'NEW',
        assignedCounselor: updatedReport.assignedCounselor || null,
        assignedCounselorName: updatedReport.assignedCounselorName || null,
        updatedAt: toIsoOrNull(updatedReport.updatedAt),
      };
    },

    async updateReportStatus(
      rawCaseCode,
      rawNewStatus,
      counselorUsername = null,
      counselorName = null,
      { reason = '', allowSystemTransitions = false } = {}
    ) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const newStatus = normalizeReportStatus(rawNewStatus, { allowLegacy: false });
      if (!newStatus || (!allowSystemTransitions && (newStatus === 'SEALED_ARCHIVE' || newStatus === 'DELETED'))) {
        const err = new Error(
          'Trạng thái xử lý không hợp lệ (chỉ chuyển trực tiếp giữa NEW, IN_PROGRESS, WAITING_STUDENT, RESOLVED).'
        );
        err.status = 400;
        err.code = 'INVALID_STATUS';
        throw err;
      }
      const existing = await ReportModel.findOne({ caseCode });
      if (!existing) return null;
      assertReportEditable(existing);

      const prevStatus = normalizeReportStatus(existing.status, { allowLegacy: true }) || 'NEW';
      const now = new Date();
      existing.status = newStatus;
      if (prevStatus !== newStatus || reason) {
        existing.statusHistory.push({
          from: prevStatus,
          to: newStatus,
          changedBy: counselorUsername || 'SYSTEM',
          reason: String(reason || '').trim(),
          at: now,
        });
      }
      if (counselorUsername && newStatus !== 'NEW' && !existing.assignedCounselor) {
        existing.assignedCounselor = counselorUsername;
        existing.assignedCounselorName = counselorName || counselorUsername;
        existing.assignedAt = existing.assignedAt || now;
      }
      if (newStatus === 'RESOLVED') {
        existing.resolvedAt = existing.resolvedAt || now;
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
      assertReportEditable(report);

      if (report.assignedCounselor && report.assignedCounselor !== username) {
        const err = new Error('Hồ sơ này đã được tư vấn viên khác tiếp nhận xử lý.');
        err.status = 409;
        err.code = 'CASE_ALREADY_CLAIMED';
        throw err;
      }

      const prevStatus = normalizeReportStatus(report.status, { allowLegacy: true }) || 'NEW';
      const now = new Date();
      report.assignedCounselor = username;
      report.assignedCounselorName = fullName || username;
      report.assignedAt = report.assignedAt || now;
      if (prevStatus === 'NEW') {
        report.status = 'IN_PROGRESS';
        report.statusHistory.push({
          from: 'NEW',
          to: 'IN_PROGRESS',
          changedBy: username || 'COUNSELOR',
          reason: 'Tư vấn viên nhận xử lý ca',
          at: now,
        });
      }
      await report.save();
      return sanitizeReport(report, { dek });
    },

    async assignCase(rawCaseCode, { counselorUsername, counselorName, assignedBy = 'SUPER_ADMIN' } = {}) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const report = await ReportModel.findOne({ caseCode });
      if (!report) return null;
      assertReportEditable(report);

      const prevStatus = normalizeReportStatus(report.status, { allowLegacy: true }) || 'NEW';
      const now = new Date();
      report.assignedCounselor = counselorUsername || null;
      report.assignedCounselorName = counselorName || counselorUsername || null;
      report.assignedAt = counselorUsername ? now : null;
      if (counselorUsername && prevStatus === 'NEW') {
        report.status = 'IN_PROGRESS';
        report.statusHistory.push({
          from: 'NEW',
          to: 'IN_PROGRESS',
          changedBy: assignedBy || 'SUPER_ADMIN',
          reason: `Phân công xử lý cho ${counselorUsername}`,
          at: now,
        });
      }
      await report.save();
      return sanitizeReport(report, { dek });
    },

    async addInternalNote(rawCaseCode, { authorUsername, authorName, authorRole, content }) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const report = await ReportModel.findOne({ caseCode });
      if (!report) return null;
      assertReportEditable(report);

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
      assertReportEditable(report);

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
      const existing = await ReportModel.findOne({ caseCode });
      if (!existing) return null;
      assertReportEditable(existing);
      const uniqueTags = Array.from(
        new Set((Array.isArray(tags) ? tags : []).map((t) => String(t).trim()).filter(Boolean))
      );
      existing.tags = uniqueTags;
      await existing.save();
      return sanitizeReport(existing, { dek });
    },

    async setCaseChatLock(rawCaseCode, { isChatLocked, lockedBy = null, lockedReason = '' } = {}) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const existing = await ReportModel.findOne({ caseCode });
      if (!existing) return null;
      assertReportEditable(existing);
      const lockState = Boolean(isChatLocked);
      existing.isChatLocked = lockState;
      existing.lockedBy = lockState ? lockedBy : null;
      existing.lockedReason = lockState ? String(lockedReason || '').trim() : '';
      await existing.save();
      return sanitizeReport(existing, { dek });
    },

    async listReportsPrioritized({ status, riskLevel } = {}) {
      const match = {
        isSealedEvidence: { $ne: true },
        status: { $nin: ['SEALED_ARCHIVE', 'DELETED'] },
      };
      const cleanStatus = status ? normalizeReportStatus(status, { allowLegacy: true }) : null;
      if (cleanStatus && cleanStatus !== 'SEALED_ARCHIVE' && cleanStatus !== 'DELETED') {
        match.status = cleanStatus;
      } else if (cleanStatus === 'SEALED_ARCHIVE' || cleanStatus === 'DELETED') {
        // Hồ sơ niêm phong/đã xóa bị ẩn khỏi hàng chờ hàng ngày của cả Counselor & Super Admin
        return [];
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
            aiEngine: 1,
            evidenceExcerpt: 1,
            detectedSignals: 1,
            legalPsychImpact: 1,
            tags: 1,
            isChatLocked: 1,
            lockedBy: 1,
            lockedReason: 1,
            status: 1,
            statusHistory: 1,
            assignedCounselor: 1,
            assignedCounselorName: 1,
            assignedAt: 1,
            firstCounselorReplyAt: 1,
            resolvedAt: 1,
            isPublicLookupRevoked: 1,
            revokedAt: 1,
            isSealedEvidence: 1,
            sealedAt: 1,
            sealedReason: 1,
            evidenceIntegrityHash: 1,
            deleteProposed: 1,
            deleteProposedBy: 1,
            deleteProposedReason: 1,
            deleteProposedAt: 1,
            studentRated: 1,
            ratingScore: 1,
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
        { status: { $ne: 'DELETED' } },
        {
          caseCode: 1,
          textContent: 1,
          studentNote: 1,
          ocrText: 1,
          aiEngine: 1,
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
        aiEngine: d.aiEngine || null,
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

    // ==================== WORKFLOW, REOPEN, FEEDBACK, VAULT & LEADERBOARD ====================
    async reopenCaseByStudent(rawCaseCode, { content, reason = '' } = {}) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const report = await ReportModel.findOne({ caseCode });
      if (!report) return null;
      assertReportEditable(report);

      const currentStatus = normalizeReportStatus(report.status, { allowLegacy: true }) || 'NEW';
      if (currentStatus !== 'RESOLVED') {
        const err = new Error('Chỉ có thể mở lại hồ sơ khi đang ở trạng thái Đã xử lý (RESOLVED).');
        err.status = 400;
        err.code = 'INVALID_REOPEN_STATE';
        throw err;
      }

      const cleanContent = String(content || '').trim();
      const now = new Date();
      let msgDoc = null;
      if (cleanContent) {
        msgDoc = await MessageModel.create({
          caseCode,
          senderRole: 'STUDENT',
          senderLabel: 'Học sinh (Ẩn danh)',
          content: encryptText(cleanContent, dek, caseCode),
        });
      }

      report.status = 'IN_PROGRESS';
      report.resolvedAt = null;
      report.statusHistory.push({
        from: 'RESOLVED',
        to: 'IN_PROGRESS',
        changedBy: 'STUDENT',
        reason: String(reason || 'Học sinh cần hỗ trợ thêm (Reopen Case)').trim(),
        at: now,
      });
      await report.save();

      return {
        report: sanitizeReport(report, { dek }),
        message: msgDoc ? sanitizeMessage(msgDoc, { dek, caseCode }) : null,
      };
    },

    async proposeDeleteCase(rawCaseCode, { proposedBy, reason } = {}) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const report = await ReportModel.findOne({ caseCode });
      if (!report) return null;
      assertReportEditable(report);

      report.deleteProposed = true;
      report.deleteProposedBy = String(proposedBy || '').trim();
      report.deleteProposedReason = String(reason || '').trim();
      report.deleteProposedAt = new Date();
      await report.save();
      return sanitizeReport(report, { dek });
    },

    async sealAndShredCase(
      rawCaseCode,
      {
        sealedReason = 'STUDENT_DELETED',
        nextStatus = 'DELETED',
        actor = 'STUDENT',
        reason = '',
        ratingScore = null,
        tokenPepper: customPepper = null,
      } = {}
    ) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      if (!SEALED_REASONS.includes(sealedReason)) {
        throw new Error('Lý do niêm phong bằng chứng không hợp lệ.');
      }

      const report = await ReportModel.findOne({ caseCode });
      if (!report) return null;
      if (report.isSealedEvidence) {
        const err = new Error('Hồ sơ đã được niêm phong trước đó.');
        err.status = 409;
        err.code = 'ALREADY_SEALED';
        throw err;
      }

      const msgDocs = await MessageModel.find({ caseCode }).sort({ createdAt: 1, _id: 1 }).lean();
      const plainReport = sanitizeReport(report, { includeImage: true, includeInternalNotes: false, dek });
      const plainMsgs = msgDocs.map((m) => sanitizeMessage(m, { dek, caseCode }));

      const now = new Date();
      const activePepper = resolveTokenPepper(customPepper || pepper);
      const integrityHash = computeEvidenceIntegrityHash({
        report: plainReport,
        messages: plainMsgs,
        sealedAt: now,
        sealedReason,
        pepper: activePepper,
      });

      const prevStatus = normalizeReportStatus(report.status, { allowLegacy: true }) || 'NEW';
      const targetStatus = ALLOWED_STATUSES.includes(nextStatus) ? nextStatus : 'SEALED_ARCHIVE';

      // Cryptographic Token Shredding: hủy hoàn toàn tokenHash & pinHash
      report.tokenHash = null;
      report.pinHash = null;
      report.hasPin = false;
      report.isPublicLookupRevoked = true;
      report.revokedAt = now;

      // Encrypted Evidence Vault Sealing
      report.isSealedEvidence = true;
      report.sealedAt = now;
      report.sealedReason = sealedReason;
      report.evidenceIntegrityHash = integrityHash;
      report.status = targetStatus;
      report.deleteProposed = false;
      if (targetStatus === 'DELETED') {
        report.deletedAt = now;
        report.deletedBy = String(actor || 'SYSTEM').trim();
        report.deletedReason = String(reason || sealedReason).trim();
      }
      if (ratingScore !== null && ratingScore !== undefined) {
        report.studentRated = true;
        report.ratingScore = Number(ratingScore);
      }

      report.statusHistory.push({
        from: prevStatus,
        to: targetStatus,
        changedBy: String(actor || 'SYSTEM').trim(),
        reason: String(reason || sealedReason).trim(),
        at: now,
      });

      await report.save();
      return sanitizeReport(report, { dek });
    },

    async softDeleteCaseByAdmin(rawCaseCode, { adminUsername, reason, tokenPepper: customPepper = null } = {}) {
      const cleanReason = String(reason || '').trim();
      if (cleanReason.length < 3) {
        const err = new Error('Vui lòng nhập lý do xóa mềm hồ sơ (tối thiểu 3 ký tự).');
        err.status = 400;
        err.code = 'VALIDATION_ERROR';
        throw err;
      }
      return repo.sealAndShredCase(rawCaseCode, {
        sealedReason: 'ADMIN_DELETED',
        nextStatus: 'DELETED',
        actor: adminUsername || 'SUPER_ADMIN',
        reason: cleanReason,
        tokenPepper: customPepper,
      });
    },

    async submitStudentFeedback(
      rawCaseCode,
      { rating, criteria, comment = '', tokenPepper: customPepper = null } = {}
    ) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const report = await ReportModel.findOne({ caseCode });
      if (!report) return null;
      assertReportEditable(report);

      const normStatus = normalizeReportStatus(report.status, { allowLegacy: true }) || 'NEW';
      if (normStatus !== 'RESOLVED') {
        const err = new Error(
          'Chỉ có thể gửi đánh giá khi Tổ tư vấn đã chuyển hồ sơ sang trạng thái Đã xử lý (RESOLVED).'
        );
        err.status = 400;
        err.code = 'FEEDBACK_NOT_ALLOWED';
        throw err;
      }
      if (report.studentRated) {
        const err = new Error('Hồ sơ này đã được gửi đánh giá trước đó.');
        err.status = 409;
        err.code = 'ALREADY_RATED';
        throw err;
      }

      let attributedUsername = report.assignedCounselor || null;
      let attributedName = report.assignedCounselorName || null;
      if (!attributedUsername && Array.isArray(report.statusHistory)) {
        for (let i = report.statusHistory.length - 1; i >= 0; i -= 1) {
          const act = report.statusHistory[i]?.changedBy;
          if (act && act !== 'STUDENT' && act !== 'SYSTEM') {
            attributedUsername = act;
            break;
          }
        }
      }

      let attributedId = null;
      if (attributedUsername) {
        const uDoc = await UserModel.findOne({ username: attributedUsername.toLowerCase() }).lean();
        if (uDoc) {
          attributedId = String(uDoc._id);
          attributedName = attributedName || uDoc.fullName;
        }
      }

      let responseTimeMinutes = null;
      if (report.createdAt) {
        const refTime = report.firstCounselorReplyAt || report.resolvedAt;
        if (refTime) {
          const diff = (new Date(refTime).getTime() - new Date(report.createdAt).getTime()) / 60000;
          if (Number.isFinite(diff) && diff >= 0) {
            responseTimeMinutes = Number(diff.toFixed(2));
          }
        }
      }

      const cleanComment = String(comment || '').trim();
      const commentEncrypted = cleanComment ? encryptText(cleanComment, dek, caseCode) : '';
      const numericRating = Number(rating);

      let createdFeedback;
      try {
        createdFeedback = await CounselorFeedbackModel.create({
          caseCode,
          counselorId: attributedId,
          counselorUsername: attributedUsername ? attributedUsername.toLowerCase() : null,
          counselorName: attributedName || null,
          rating: numericRating,
          criteria: {
            speed: Number(criteria?.speed || numericRating),
            empathy: Number(criteria?.empathy || numericRating),
            helpfulness: Number(criteria?.helpfulness || numericRating),
          },
          commentEncrypted,
          responseTimeMinutes,
          createdAt: new Date(),
        });
      } catch (err) {
        if (err?.code === 11000) {
          const dupErr = new Error('Hồ sơ này đã được gửi đánh giá trước đó.');
          dupErr.status = 409;
          dupErr.code = 'ALREADY_RATED';
          throw dupErr;
        }
        throw err;
      }

      let sealedReport;
      try {
        sealedReport = await repo.sealAndShredCase(caseCode, {
          sealedReason: 'STUDENT_RATED_AND_CLOSED',
          nextStatus: 'SEALED_ARCHIVE',
          actor: 'STUDENT',
          reason: 'Học sinh hoàn tất đánh giá và tự động niêm phong bằng chứng',
          ratingScore: numericRating,
          tokenPepper: customPepper,
        });
      } catch (err) {
        await CounselorFeedbackModel.deleteOne({ caseCode }).catch(() => {});
        throw err;
      }

      return {
        feedback: {
          id: String(createdFeedback._id),
          caseCode: createdFeedback.caseCode,
          counselorId: createdFeedback.counselorId || null,
          counselorUsername: createdFeedback.counselorUsername || null,
          rating: createdFeedback.rating,
          criteria: createdFeedback.criteria,
          responseTimeMinutes: createdFeedback.responseTimeMinutes,
          createdAt: toIsoOrNull(createdFeedback.createdAt),
        },
        report: sealedReport,
      };
    },

    async getCounselorLeaderboard({
      timeframe = 'all',
      viewerRole = 'COUNSELOR',
      viewerUsername = null,
    } = {}) {
      const [usersList, reportDocs, feedbackDocs] = await Promise.all([
        UserModel.find({}, { passwordHash: 0 }).lean(),
        ReportModel.find(
          {},
          {
            caseCode: 1,
            status: 1,
            assignedCounselor: 1,
            assignedCounselorName: 1,
            firstCounselorReplyAt: 1,
            resolvedAt: 1,
            sealedAt: 1,
            sealedReason: 1,
            updatedAt: 1,
            createdAt: 1,
          }
        ).lean(),
        CounselorFeedbackModel.find({}).sort({ createdAt: -1 }).lean(),
      ]);

      return computeLeaderboardFromData({
        usersList,
        reportDocs,
        feedbackDocs,
        timeframe,
        viewerRole,
        viewerUsername,
        dek,
      });
    },

    async listSealedVaultCases() {
      const docs = await ReportModel.find(
        {
          $or: [{ isSealedEvidence: true }, { status: { $in: ['SEALED_ARCHIVE', 'DELETED'] } }],
        },
        {
          caseCode: 1,
          gradeLevel: 1,
          riskLevel: 1,
          category: 1,
          status: 1,
          isSealedEvidence: 1,
          isPublicLookupRevoked: 1,
          sealedAt: 1,
          sealedReason: 1,
          evidenceIntegrityHash: 1,
          deletedAt: 1,
          deletedBy: 1,
          deletedReason: 1,
          assignedCounselorName: 1,
          studentRated: 1,
          ratingScore: 1,
          createdAt: 1,
          updatedAt: 1,
        }
      )
        .sort({ sealedAt: -1, updatedAt: -1 })
        .lean();

      const caseCodes = docs.map((d) => d.caseCode);
      const msgCountsArr =
        caseCodes.length > 0
          ? await MessageModel.aggregate([
              { $match: { caseCode: { $in: caseCodes } } },
              { $group: { _id: '$caseCode', count: { $sum: 1 } } },
            ])
          : [];
      const countMap = new Map(msgCountsArr.map((c) => [c._id, c.count]));

      return docs.map((d) => ({
        caseCode: d.caseCode,
        gradeLevel: d.gradeLevel || 'ANONYMOUS',
        riskLevel: Number(d.riskLevel),
        category: d.category,
        status: normalizeReportStatus(d.status, { allowLegacy: true }) || d.status,
        isSealedEvidence: Boolean(d.isSealedEvidence),
        isPublicLookupRevoked: Boolean(d.isPublicLookupRevoked),
        sealedAt: toIsoOrNull(d.sealedAt),
        sealedReason: d.sealedReason || null,
        hasIntegrityHash: Boolean(d.evidenceIntegrityHash),
        evidenceIntegrityHashPrefix: d.evidenceIntegrityHash
          ? `${String(d.evidenceIntegrityHash).slice(0, 12)}...`
          : null,
        deletedAt: toIsoOrNull(d.deletedAt),
        deletedBy: d.deletedBy || null,
        deletedReason: d.deletedReason || '',
        assignedCounselorName: d.assignedCounselorName || null,
        studentRated: Boolean(d.studentRated),
        ratingScore: d.ratingScore ?? null,
        messageCount: countMap.get(d.caseCode) || 0,
        createdAt: toIsoOrNull(d.createdAt),
      }));
    },

    async unsealVaultCase(rawCaseCode, { tokenPepper: customPepper = null } = {}) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const reportDoc = await ReportModel.findOne({ caseCode }).lean();
      if (!reportDoc) return null;

      const msgDocs = await MessageModel.find({ caseCode }).sort({ createdAt: 1, _id: 1 }).lean();
      const activePepper = resolveTokenPepper(customPepper || pepper);

      let decryptionTamper = false;
      let tamperDetail = '';
      let sanitizedReport = null;
      let sanitizedMsgs = [];

      try {
        sanitizedReport = sanitizeReport(reportDoc, {
          includeImage: true,
          includeInternalNotes: true,
          dek,
        });
        sanitizedMsgs = msgDocs.map((m) => sanitizeMessage(m, { dek, caseCode }));
      } catch (err) {
        decryptionTamper = true;
        tamperDetail = `Lỗi giải mã AES-256-GCM: ${err.message}`;
        sanitizedReport = {
          caseCode: reportDoc.caseCode,
          status: normalizeReportStatus(reportDoc.status, { allowLegacy: true }) || reportDoc.status,
          riskLevel: Number(reportDoc.riskLevel),
          category: reportDoc.category,
          sealedAt: toIsoOrNull(reportDoc.sealedAt),
          sealedReason: reportDoc.sealedReason || null,
          evidenceIntegrityHash: reportDoc.evidenceIntegrityHash || null,
        };
      }

      let integrityValid = false;
      if (!decryptionTamper && reportDoc.evidenceIntegrityHash && reportDoc.sealedAt) {
        integrityValid = verifyEvidenceIntegrityHash({
          expectedHash: reportDoc.evidenceIntegrityHash,
          report: sanitizedReport,
          messages: sanitizedMsgs,
          sealedAt: reportDoc.sealedAt,
          sealedReason: reportDoc.sealedReason,
          pepper: activePepper,
        });
        if (!integrityValid) {
          tamperDetail =
            'Mã băm toàn vẹn (SHA-256 Evidence Integrity Hash) không khớp với nội dung hồ sơ/tin nhắn hiện tại.';
        }
      } else if (!decryptionTamper) {
        tamperDetail = 'Hồ sơ chưa có mã băm niêm phong hợp lệ.';
      }

      return {
        report: sanitizedReport,
        messages: sanitizedMsgs,
        integrity: {
          valid: Boolean(integrityValid && !decryptionTamper),
          tamperDetected: Boolean(!integrityValid || decryptionTamper),
          badgeLabel:
            integrityValid && !decryptionTamper
              ? 'Bằng chứng nguyên vẹn 100%'
              : 'CẢNH BÁO: Phát hiện dấu hiệu can thiệp dữ liệu',
          detail: tamperDetail || 'Đã xác thực chữ ký băm toàn vẹn SHA-256 và giải mã AES-256-GCM.',
          expectedHash: reportDoc.evidenceIntegrityHash || null,
          sealedAt: toIsoOrNull(reportDoc.sealedAt),
          sealedReason: reportDoc.sealedReason || null,
        },
      };
    },

    async _inspectRawFeedback(rawCaseCode) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      return CounselorFeedbackModel.findOne({ caseCode }).lean();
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
  const pepper = resolveTokenPepper(options.tokenPepper);
  const reports = new Map(); // caseCode -> raw doc
  const tokenHashIndex = new Map(); // tokenHash -> caseCode
  const messages = [];
  const feedbacks = new Map(); // caseCode -> raw feedback doc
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
        aiEngine: ALLOWED_AI_ENGINES.includes(payload.aiEngine) ? payload.aiEngine : 'CLOUD_GEMINI',
        tags: Array.isArray(payload.tags) ? payload.tags : [],
        isChatLocked: false,
        lockedBy: null,
        lockedReason: '',
        status: 'NEW',
        statusHistory: [
          {
            from: null,
            to: 'NEW',
            changedBy: 'STUDENT',
            reason: 'Tiếp nhận báo cáo ban đầu',
            at: now,
          },
        ],
        assignedCounselor: null,
        assignedCounselorName: null,
        assignedAt: null,
        firstCounselorReplyAt: null,
        resolvedAt: null,
        internalNotes: [],
        riskHistory: [],
        isPublicLookupRevoked: false,
        revokedAt: null,
        isSealedEvidence: false,
        sealedAt: null,
        sealedReason: null,
        evidenceIntegrityHash: null,
        deleteProposed: false,
        deleteProposedBy: null,
        deleteProposedReason: '',
        deleteProposedAt: null,
        deletedAt: null,
        deletedBy: null,
        deletedReason: '',
        studentRated: false,
        ratingScore: null,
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
      const normStatus = normalizeReportStatus(doc.status, { allowLegacy: true }) || 'NEW';
      if (
        doc.isPublicLookupRevoked ||
        doc.isSealedEvidence ||
        normStatus === 'SEALED_ARCHIVE' ||
        normStatus === 'DELETED'
      ) {
        return null;
      }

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

    async _inspectRawFeedback(rawCaseCode) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      const doc = feedbacks.get(caseCode);
      return doc ? JSON.parse(JSON.stringify(doc)) : null;
    },

    async _mutateRawReportForTest(rawCaseCode, mutatorFn) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      const doc = reports.get(caseCode);
      if (!doc || typeof mutatorFn !== 'function') return null;
      mutatorFn(doc, { messages, feedbacks });
      return JSON.parse(JSON.stringify(doc));
    },

    async addMessage(rawCaseCode, senderRole, content, optionsArg = {}) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      if (!ALLOWED_MESSAGE_ROLES.includes(senderRole)) {
        throw new Error('Vai trò tin nhắn không hợp lệ.');
      }
      const doc = reports.get(caseCode);
      if (!doc) return null;
      assertReportEditable(doc);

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

      const currentStatus = normalizeReportStatus(doc.status, { allowLegacy: true }) || 'NEW';
      if (senderRole === 'COUNSELOR') {
        if (optionsArg.markWaitingStudent && currentStatus !== 'RESOLVED') {
          if (currentStatus !== 'WAITING_STUDENT') {
            doc.statusHistory.push({
              _id: new mongoose.Types.ObjectId().toString(),
              from: currentStatus,
              to: 'WAITING_STUDENT',
              changedBy: optionsArg.counselorUsername || 'COUNSELOR',
              reason: 'Tư vấn viên đã phản hồi, chờ học sinh trả lời',
              at: now,
            });
          }
          doc.status = 'WAITING_STUDENT';
        } else if (currentStatus === 'NEW') {
          doc.status = 'IN_PROGRESS';
          doc.statusHistory.push({
            _id: new mongoose.Types.ObjectId().toString(),
            from: 'NEW',
            to: 'IN_PROGRESS',
            changedBy: optionsArg.counselorUsername || 'COUNSELOR',
            reason: 'Tư vấn viên phản hồi hỗ trợ',
            at: now,
          });
        }
        if (!doc.assignedCounselor && optionsArg.counselorUsername) {
          doc.assignedCounselor = optionsArg.counselorUsername;
          doc.assignedCounselorName = optionsArg.counselorName || optionsArg.counselorUsername;
          doc.assignedAt = now;
        }
        if (!doc.firstCounselorReplyAt) {
          doc.firstCounselorReplyAt = now;
        }
      } else if (senderRole === 'STUDENT' && currentStatus === 'WAITING_STUDENT') {
        doc.status = 'IN_PROGRESS';
        doc.statusHistory.push({
          _id: new mongoose.Types.ObjectId().toString(),
          from: 'WAITING_STUDENT',
          to: 'IN_PROGRESS',
          changedBy: 'STUDENT',
          reason: 'Học sinh đã gửi phản hồi mới',
          at: now,
        });
      }
      doc.updatedAt = now;

      return {
        message: sanitizeMessage(msg, { dek, caseCode }),
        status: normalizeReportStatus(doc.status, { allowLegacy: true }) || 'NEW',
        assignedCounselor: doc.assignedCounselor,
        assignedCounselorName: doc.assignedCounselorName || null,
        updatedAt: doc.updatedAt.toISOString(),
      };
    },

    async updateReportStatus(
      rawCaseCode,
      rawNewStatus,
      counselorUsername = null,
      counselorName = null,
      { reason = '', allowSystemTransitions = false } = {}
    ) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const newStatus = normalizeReportStatus(rawNewStatus, { allowLegacy: false });
      if (!newStatus || (!allowSystemTransitions && (newStatus === 'SEALED_ARCHIVE' || newStatus === 'DELETED'))) {
        const err = new Error(
          'Trạng thái xử lý không hợp lệ (chỉ chuyển trực tiếp giữa NEW, IN_PROGRESS, WAITING_STUDENT, RESOLVED).'
        );
        err.status = 400;
        err.code = 'INVALID_STATUS';
        throw err;
      }
      const doc = reports.get(caseCode);
      if (!doc) return null;
      assertReportEditable(doc);

      const prevStatus = normalizeReportStatus(doc.status, { allowLegacy: true }) || 'NEW';
      const now = new Date();
      doc.status = newStatus;
      if (prevStatus !== newStatus || reason) {
        doc.statusHistory.push({
          _id: new mongoose.Types.ObjectId().toString(),
          from: prevStatus,
          to: newStatus,
          changedBy: counselorUsername || 'SYSTEM',
          reason: String(reason || '').trim(),
          at: now,
        });
      }
      if (counselorUsername && newStatus !== 'NEW' && !doc.assignedCounselor) {
        doc.assignedCounselor = counselorUsername;
        doc.assignedCounselorName = counselorName || counselorUsername;
        doc.assignedAt = doc.assignedAt || now;
      }
      doc.resolvedAt = newStatus === 'RESOLVED' ? doc.resolvedAt || now : null;
      doc.updatedAt = now;
      await validateWithModel(ReportModel, doc);
      return sanitizeReport(doc, { dek });
    },

    async claimCase(rawCaseCode, { username, fullName } = {}) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const doc = reports.get(caseCode);
      if (!doc) return null;
      assertReportEditable(doc);

      if (doc.assignedCounselor && doc.assignedCounselor !== username) {
        const err = new Error('Hồ sơ này đã được tư vấn viên khác tiếp nhận xử lý.');
        err.status = 409;
        err.code = 'CASE_ALREADY_CLAIMED';
        throw err;
      }

      const prevStatus = normalizeReportStatus(doc.status, { allowLegacy: true }) || 'NEW';
      const now = new Date();
      doc.assignedCounselor = username;
      doc.assignedCounselorName = fullName || username;
      doc.assignedAt = doc.assignedAt || now;
      if (prevStatus === 'NEW') {
        doc.status = 'IN_PROGRESS';
        doc.statusHistory.push({
          _id: new mongoose.Types.ObjectId().toString(),
          from: 'NEW',
          to: 'IN_PROGRESS',
          changedBy: username || 'COUNSELOR',
          reason: 'Tư vấn viên nhận xử lý ca',
          at: now,
        });
      }
      doc.updatedAt = now;
      return sanitizeReport(doc, { dek });
    },

    async assignCase(rawCaseCode, { counselorUsername, counselorName, assignedBy = 'SUPER_ADMIN' } = {}) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const doc = reports.get(caseCode);
      if (!doc) return null;
      assertReportEditable(doc);

      const prevStatus = normalizeReportStatus(doc.status, { allowLegacy: true }) || 'NEW';
      const now = new Date();
      doc.assignedCounselor = counselorUsername || null;
      doc.assignedCounselorName = counselorName || counselorUsername || null;
      doc.assignedAt = counselorUsername ? now : null;
      if (counselorUsername && prevStatus === 'NEW') {
        doc.status = 'IN_PROGRESS';
        doc.statusHistory.push({
          _id: new mongoose.Types.ObjectId().toString(),
          from: 'NEW',
          to: 'IN_PROGRESS',
          changedBy: assignedBy || 'SUPER_ADMIN',
          reason: `Phân công xử lý cho ${counselorUsername}`,
          at: now,
        });
      }
      doc.updatedAt = now;
      return sanitizeReport(doc, { dek });
    },

    async addInternalNote(rawCaseCode, { authorUsername, authorName, authorRole, content }) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const doc = reports.get(caseCode);
      if (!doc) return null;
      assertReportEditable(doc);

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
      assertReportEditable(doc);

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
      assertReportEditable(doc);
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
      assertReportEditable(doc);
      const lockState = Boolean(isChatLocked);
      doc.isChatLocked = lockState;
      doc.lockedBy = lockState ? lockedBy : null;
      doc.lockedReason = lockState ? String(lockedReason || '').trim() : '';
      doc.updatedAt = new Date();
      return sanitizeReport(doc, { dek });
    },

    async listReportsPrioritized({ status, riskLevel } = {}) {
      const parsedRisk = Number(riskLevel);
      const validStatus = status ? normalizeReportStatus(status, { allowLegacy: true }) : null;
      if (validStatus === 'SEALED_ARCHIVE' || validStatus === 'DELETED') {
        return [];
      }
      const validRisk = ALLOWED_RISK_LEVELS.includes(parsedRisk) ? parsedRisk : null;

      return Array.from(reports.values())
        .filter((r) => {
          const norm = normalizeReportStatus(r.status, { allowLegacy: true }) || 'NEW';
          if (r.isSealedEvidence || norm === 'SEALED_ARCHIVE' || norm === 'DELETED') return false;
          return (!validStatus || norm === validStatus) && (!validRisk || r.riskLevel === validRisk);
        })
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
        .filter((d) => normalizeReportStatus(d.status, { allowLegacy: true }) !== 'DELETED')
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, limit)
        .map((d) => ({
          caseCode: d.caseCode,
          textContent: safeDecrypt(d.textContent || '', dek, d.caseCode),
          studentNote: safeDecrypt(d.studentNote || '', dek, d.caseCode),
          ocrText: safeDecrypt(d.ocrText || '', dek, d.caseCode),
          aiEngine: d.aiEngine || null,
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

    async reopenCaseByStudent(rawCaseCode, { content, reason = '' } = {}) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const doc = reports.get(caseCode);
      if (!doc) return null;
      assertReportEditable(doc);

      const currentStatus = normalizeReportStatus(doc.status, { allowLegacy: true }) || 'NEW';
      if (currentStatus !== 'RESOLVED') {
        const err = new Error('Chỉ có thể mở lại hồ sơ khi đang ở trạng thái Đã xử lý (RESOLVED).');
        err.status = 400;
        err.code = 'INVALID_REOPEN_STATE';
        throw err;
      }

      const now = new Date();
      let addedMsg = null;
      const cleanContent = String(content || '').trim();
      if (cleanContent) {
        const msg = {
          _id: new mongoose.Types.ObjectId().toString(),
          caseCode,
          senderRole: 'STUDENT',
          senderLabel: 'Học sinh (Ẩn danh)',
          content: encryptText(cleanContent, dek, caseCode),
          createdAt: now,
        };
        await validateWithModel(MessageModel, msg);
        messages.push(msg);
        addedMsg = sanitizeMessage(msg, { dek, caseCode });
      }

      doc.status = 'IN_PROGRESS';
      doc.resolvedAt = null;
      doc.statusHistory.push({
        _id: new mongoose.Types.ObjectId().toString(),
        from: 'RESOLVED',
        to: 'IN_PROGRESS',
        changedBy: 'STUDENT',
        reason: String(reason || 'Học sinh cần hỗ trợ thêm (Reopen Case)').trim(),
        at: now,
      });
      doc.updatedAt = now;
      await validateWithModel(ReportModel, doc);

      return {
        report: sanitizeReport(doc, { dek }),
        message: addedMsg,
      };
    },

    async proposeDeleteCase(rawCaseCode, { proposedBy, reason } = {}) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const doc = reports.get(caseCode);
      if (!doc) return null;
      assertReportEditable(doc);

      doc.deleteProposed = true;
      doc.deleteProposedBy = String(proposedBy || '').trim();
      doc.deleteProposedReason = String(reason || '').trim();
      doc.deleteProposedAt = new Date();
      doc.updatedAt = new Date();
      await validateWithModel(ReportModel, doc);
      return sanitizeReport(doc, { dek });
    },

    async sealAndShredCase(
      rawCaseCode,
      {
        sealedReason = 'STUDENT_DELETED',
        nextStatus = 'DELETED',
        actor = 'STUDENT',
        reason = '',
        ratingScore = null,
        tokenPepper: customPepper = null,
      } = {}
    ) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      if (!SEALED_REASONS.includes(sealedReason)) {
        throw new Error('Lý do niêm phong bằng chứng không hợp lệ.');
      }
      const doc = reports.get(caseCode);
      if (!doc) return null;
      if (doc.isSealedEvidence) {
        const err = new Error('Hồ sơ đã được niêm phong trước đó.');
        err.status = 409;
        err.code = 'ALREADY_SEALED';
        throw err;
      }

      const thread = messages
        .filter((m) => m.caseCode === caseCode)
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((m) => sanitizeMessage(m, { dek, caseCode }));
      const plainReport = sanitizeReport(doc, { includeImage: true, includeInternalNotes: false, dek });

      const now = new Date();
      const activePepper = resolveTokenPepper(customPepper || pepper);
      const integrityHash = computeEvidenceIntegrityHash({
        report: plainReport,
        messages: thread,
        sealedAt: now,
        sealedReason,
        pepper: activePepper,
      });

      const prevStatus = normalizeReportStatus(doc.status, { allowLegacy: true }) || 'NEW';
      const targetStatus = ALLOWED_STATUSES.includes(nextStatus) ? nextStatus : 'SEALED_ARCHIVE';

      if (doc.tokenHash) {
        tokenHashIndex.delete(String(doc.tokenHash).toLowerCase());
      }
      doc.tokenHash = null;
      doc.pinHash = null;
      doc.hasPin = false;
      doc.isPublicLookupRevoked = true;
      doc.revokedAt = now;

      doc.isSealedEvidence = true;
      doc.sealedAt = now;
      doc.sealedReason = sealedReason;
      doc.evidenceIntegrityHash = integrityHash;
      doc.status = targetStatus;
      doc.deleteProposed = false;
      if (targetStatus === 'DELETED') {
        doc.deletedAt = now;
        doc.deletedBy = String(actor || 'SYSTEM').trim();
        doc.deletedReason = String(reason || sealedReason).trim();
      }
      if (ratingScore !== null && ratingScore !== undefined) {
        doc.studentRated = true;
        doc.ratingScore = Number(ratingScore);
      }

      doc.statusHistory.push({
        _id: new mongoose.Types.ObjectId().toString(),
        from: prevStatus,
        to: targetStatus,
        changedBy: String(actor || 'SYSTEM').trim(),
        reason: String(reason || sealedReason).trim(),
        at: now,
      });
      doc.updatedAt = now;
      await validateWithModel(ReportModel, doc);
      return sanitizeReport(doc, { dek });
    },

    async softDeleteCaseByAdmin(rawCaseCode, { adminUsername, reason, tokenPepper: customPepper = null } = {}) {
      const cleanReason = String(reason || '').trim();
      if (cleanReason.length < 3) {
        const err = new Error('Vui lòng nhập lý do xóa mềm hồ sơ (tối thiểu 3 ký tự).');
        err.status = 400;
        err.code = 'VALIDATION_ERROR';
        throw err;
      }
      return memRepo.sealAndShredCase(rawCaseCode, {
        sealedReason: 'ADMIN_DELETED',
        nextStatus: 'DELETED',
        actor: adminUsername || 'SUPER_ADMIN',
        reason: cleanReason,
        tokenPepper: customPepper,
      });
    },

    async submitStudentFeedback(
      rawCaseCode,
      { rating, criteria, comment = '', tokenPepper: customPepper = null } = {}
    ) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const doc = reports.get(caseCode);
      if (!doc) return null;
      assertReportEditable(doc);

      const normStatus = normalizeReportStatus(doc.status, { allowLegacy: true }) || 'NEW';
      if (normStatus !== 'RESOLVED') {
        const err = new Error(
          'Chỉ có thể gửi đánh giá khi Tổ tư vấn đã chuyển hồ sơ sang trạng thái Đã xử lý (RESOLVED).'
        );
        err.status = 400;
        err.code = 'FEEDBACK_NOT_ALLOWED';
        throw err;
      }
      if (doc.studentRated || feedbacks.has(caseCode)) {
        const err = new Error('Hồ sơ này đã được gửi đánh giá trước đó.');
        err.status = 409;
        err.code = 'ALREADY_RATED';
        throw err;
      }

      let attributedUsername = doc.assignedCounselor || null;
      let attributedName = doc.assignedCounselorName || null;
      if (!attributedUsername && Array.isArray(doc.statusHistory)) {
        for (let i = doc.statusHistory.length - 1; i >= 0; i -= 1) {
          const act = doc.statusHistory[i]?.changedBy;
          if (act && act !== 'STUDENT' && act !== 'SYSTEM') {
            attributedUsername = act;
            break;
          }
        }
      }

      let attributedId = null;
      if (attributedUsername) {
        const cleanU = attributedUsername.toLowerCase();
        for (const u of users.values()) {
          if (u.username === cleanU) {
            attributedId = String(u._id);
            attributedName = attributedName || u.fullName;
            break;
          }
        }
      }

      let responseTimeMinutes = null;
      if (doc.createdAt) {
        const refTime = doc.firstCounselorReplyAt || doc.resolvedAt;
        if (refTime) {
          const diff = (new Date(refTime).getTime() - new Date(doc.createdAt).getTime()) / 60000;
          if (Number.isFinite(diff) && diff >= 0) {
            responseTimeMinutes = Number(diff.toFixed(2));
          }
        }
      }

      const cleanComment = String(comment || '').trim();
      const commentEncrypted = cleanComment ? encryptText(cleanComment, dek, caseCode) : '';
      const numericRating = Number(rating);

      const fbData = {
        _id: new mongoose.Types.ObjectId().toString(),
        caseCode,
        counselorId: attributedId,
        counselorUsername: attributedUsername ? attributedUsername.toLowerCase() : null,
        counselorName: attributedName || null,
        rating: numericRating,
        criteria: {
          speed: Number(criteria?.speed || numericRating),
          empathy: Number(criteria?.empathy || numericRating),
          helpfulness: Number(criteria?.helpfulness || numericRating),
        },
        commentEncrypted,
        responseTimeMinutes,
        createdAt: new Date(),
      };
      await validateWithModel(CounselorFeedbackModel, fbData);
      feedbacks.set(caseCode, fbData);

      let sealedReport;
      try {
        sealedReport = await memRepo.sealAndShredCase(caseCode, {
          sealedReason: 'STUDENT_RATED_AND_CLOSED',
          nextStatus: 'SEALED_ARCHIVE',
          actor: 'STUDENT',
          reason: 'Học sinh hoàn tất đánh giá và tự động niêm phong bằng chứng',
          ratingScore: numericRating,
          tokenPepper: customPepper,
        });
      } catch (err) {
        feedbacks.delete(caseCode);
        throw err;
      }

      return {
        feedback: {
          id: fbData._id,
          caseCode: fbData.caseCode,
          counselorId: fbData.counselorId || null,
          counselorUsername: fbData.counselorUsername || null,
          rating: fbData.rating,
          criteria: fbData.criteria,
          responseTimeMinutes: fbData.responseTimeMinutes,
          createdAt: toIsoOrNull(fbData.createdAt),
        },
        report: sealedReport,
      };
    },

    async getCounselorLeaderboard({
      timeframe = 'all',
      viewerRole = 'COUNSELOR',
      viewerUsername = null,
    } = {}) {
      return computeLeaderboardFromData({
        usersList: Array.from(users.values()),
        reportDocs: Array.from(reports.values()),
        feedbackDocs: Array.from(feedbacks.values()),
        timeframe,
        viewerRole,
        viewerUsername,
        dek,
      });
    },

    async listSealedVaultCases() {
      return Array.from(reports.values())
        .filter((d) => {
          const norm = normalizeReportStatus(d.status, { allowLegacy: true }) || 'NEW';
          return d.isSealedEvidence || norm === 'SEALED_ARCHIVE' || norm === 'DELETED';
        })
        .sort((a, b) => new Date(b.sealedAt || b.updatedAt) - new Date(a.sealedAt || a.updatedAt))
        .map((d) => {
          const msgCount = messages.filter((m) => m.caseCode === d.caseCode).length;
          return {
            caseCode: d.caseCode,
            gradeLevel: d.gradeLevel || 'ANONYMOUS',
            riskLevel: Number(d.riskLevel),
            category: d.category,
            status: normalizeReportStatus(d.status, { allowLegacy: true }) || d.status,
            isSealedEvidence: Boolean(d.isSealedEvidence),
            isPublicLookupRevoked: Boolean(d.isPublicLookupRevoked),
            sealedAt: toIsoOrNull(d.sealedAt),
            sealedReason: d.sealedReason || null,
            hasIntegrityHash: Boolean(d.evidenceIntegrityHash),
            evidenceIntegrityHashPrefix: d.evidenceIntegrityHash
              ? `${String(d.evidenceIntegrityHash).slice(0, 12)}...`
              : null,
            deletedAt: toIsoOrNull(d.deletedAt),
            deletedBy: d.deletedBy || null,
            deletedReason: d.deletedReason || '',
            assignedCounselorName: d.assignedCounselorName || null,
            studentRated: Boolean(d.studentRated),
            ratingScore: d.ratingScore ?? null,
            messageCount: msgCount,
            createdAt: toIsoOrNull(d.createdAt),
          };
        });
    },

    async unsealVaultCase(rawCaseCode, { tokenPepper: customPepper = null } = {}) {
      const caseCode = String(rawCaseCode || '').trim().toUpperCase();
      if (!CASE_CODE_REGEX.test(caseCode)) return null;
      const doc = reports.get(caseCode);
      if (!doc) return null;

      const rawMsgs = messages
        .filter((m) => m.caseCode === caseCode)
        .sort((a, b) => a.createdAt - b.createdAt);
      const activePepper = resolveTokenPepper(customPepper || pepper);

      let decryptionTamper = false;
      let tamperDetail = '';
      let sanitizedReport = null;
      let sanitizedMsgs = [];

      try {
        sanitizedReport = sanitizeReport(doc, {
          includeImage: true,
          includeInternalNotes: true,
          dek,
        });
        sanitizedMsgs = rawMsgs.map((m) => sanitizeMessage(m, { dek, caseCode }));
      } catch (err) {
        decryptionTamper = true;
        tamperDetail = `Lỗi giải mã AES-256-GCM: ${err.message}`;
        sanitizedReport = {
          caseCode: doc.caseCode,
          status: normalizeReportStatus(doc.status, { allowLegacy: true }) || doc.status,
          riskLevel: Number(doc.riskLevel),
          category: doc.category,
          sealedAt: toIsoOrNull(doc.sealedAt),
          sealedReason: doc.sealedReason || null,
          evidenceIntegrityHash: doc.evidenceIntegrityHash || null,
        };
      }

      let integrityValid = false;
      if (!decryptionTamper && doc.evidenceIntegrityHash && doc.sealedAt) {
        integrityValid = verifyEvidenceIntegrityHash({
          expectedHash: doc.evidenceIntegrityHash,
          report: sanitizedReport,
          messages: sanitizedMsgs,
          sealedAt: doc.sealedAt,
          sealedReason: doc.sealedReason,
          pepper: activePepper,
        });
        if (!integrityValid) {
          tamperDetail =
            'Mã băm toàn vẹn (SHA-256 Evidence Integrity Hash) không khớp với nội dung hồ sơ/tin nhắn hiện tại.';
        }
      } else if (!decryptionTamper) {
        tamperDetail = 'Hồ sơ chưa có mã băm niêm phong hợp lệ.';
      }

      return {
        report: sanitizedReport,
        messages: sanitizedMsgs,
        integrity: {
          valid: Boolean(integrityValid && !decryptionTamper),
          tamperDetected: Boolean(!integrityValid || decryptionTamper),
          badgeLabel:
            integrityValid && !decryptionTamper
              ? 'Bằng chứng nguyên vẹn 100%'
              : 'CẢNH BÁO: Phát hiện dấu hiệu can thiệp dữ liệu',
          detail: tamperDetail || 'Đã xác thực chữ ký băm toàn vẹn SHA-256 và giải mã AES-256-GCM.',
          expectedHash: doc.evidenceIntegrityHash || null,
          sealedAt: toIsoOrNull(doc.sealedAt),
          sealedReason: doc.sealedReason || null,
        },
      };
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
      feedbacks.clear();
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
  normalizeMongoConnectionConfig,
  sanitizeReport,
  sanitizeReportForStudent,
  sanitizeMessage,
  sanitizeUser,
  sanitizeAuditLog,
};
