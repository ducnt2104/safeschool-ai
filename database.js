'use strict';

require('dotenv').config();

const crypto = require('node:crypto');
const mongoose = require('mongoose');
const {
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
} = require('./src/db/models');
const { hashPassword } = require('./src/services/auth');

function sanitizeReport(doc, { includeImage = true } = {}) {
  if (!doc) return null;
  const obj = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  return {
    tokenId: obj.tokenId,
    gradeLevel: obj.gradeLevel || 'ANONYMOUS',
    textContent: obj.textContent || '',
    ocrText: obj.ocrText || '',
    studentNote: obj.studentNote || '',
    hasImage: Boolean(obj.evidenceImage),
    evidenceImage: includeImage ? obj.evidenceImage || null : undefined,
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
    duplicateOfTokenId: obj.duplicateOfTokenId || null,
    duplicateReason: obj.duplicateReason || null,
    riskLevel: Number(obj.riskLevel),
    urgentAlert: Boolean(obj.urgentAlert || Number(obj.riskLevel) === 3),
    category: obj.category,
    confidenceScore: Number(obj.confidenceScore || 0),
    evidenceExcerpt: obj.evidenceExcerpt || '',
    detectedSignals: obj.detectedSignals || '',
    legalPsychImpact: obj.legalPsychImpact || '',
    psychologicalFirstAid: obj.psychologicalFirstAid || '',
    actionableSteps: Array.isArray(obj.actionableSteps) ? obj.actionableSteps : [],
    status: obj.status || 'pending',
    assignedCounselor: obj.assignedCounselor || null,
    createdAt: obj.createdAt instanceof Date ? obj.createdAt.toISOString() : obj.createdAt,
    updatedAt: obj.updatedAt instanceof Date ? obj.updatedAt.toISOString() : obj.updatedAt,
  };
}

function sanitizeMessage(doc) {
  if (!doc) return null;
  const obj = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  return {
    id: String(obj._id || obj.id),
    tokenId: obj.tokenId,
    senderRole: obj.senderRole,
    senderLabel: obj.senderLabel || '',
    content: obj.content,
    createdAt: obj.createdAt instanceof Date ? obj.createdAt.toISOString() : obj.createdAt,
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
    createdBy: obj.createdBy || 'SYSTEM',
    lastLogin: obj.lastLogin instanceof Date ? obj.lastLogin.toISOString() : obj.lastLogin || null,
    createdAt: obj.createdAt instanceof Date ? obj.createdAt.toISOString() : obj.createdAt,
    updatedAt: obj.updatedAt instanceof Date ? obj.updatedAt.toISOString() : obj.updatedAt,
  };
  if (includePasswordHash) {
    safe.passwordHash = obj.passwordHash;
  }
  return safe;
}

function defaultLabelForRole(senderRole, explicitLabel) {
  if (explicitLabel && String(explicitLabel).trim()) return String(explicitLabel).trim();
  if (senderRole === 'STUDENT') return 'Học sinh (Ẩn danh)';
  if (senderRole === 'AI') return 'Trợ lý AI Sơ cứu 24/7';
  return 'Tổ Tư vấn Nhà trường';
}

async function connectMongoDatabase(mongoUri, options = {}) {
  const uri = String(mongoUri || process.env.MONGODB_URI || '').trim();
  if (!uri) {
    throw new Error(
      '[MongoDB] Thiếu biến môi trường MONGODB_URI. Vui lòng cấu hình chuỗi kết nối MongoDB Atlas/Local trong .env.'
    );
  }

  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: options.serverSelectionTimeoutMS || 8000,
    maxPoolSize: options.maxPoolSize || 10,
  });

  await Promise.all([
    ReportModel.createIndexes(),
    MessageModel.createIndexes(),
    UserModel.createIndexes(),
  ]);

  async function createUniqueTokenId() {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const candidate = generateTokenId(8);
      const exists = await ReportModel.exists({ tokenId: candidate });
      if (!exists) return candidate;
    }
    throw new Error('Không thể cấp mã tra cứu Token ID duy nhất, vui lòng thử lại.');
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
      const tokenId = await createUniqueTokenId();
      const riskLevel = Number(payload.riskLevel);
      if (!ALLOWED_RISK_LEVELS.includes(riskLevel)) {
        throw new Error('Cấp độ rủi ro không hợp lệ (chỉ chấp nhận 1, 2 hoặc 3).');
      }
      const validGrade = ALLOWED_GRADES.includes(payload.gradeLevel)
        ? payload.gradeLevel
        : 'ANONYMOUS';

      const doc = await ReportModel.create({
        tokenId,
        gradeLevel: validGrade,
        textContent: payload.textContent || '',
        ocrText: payload.ocrText || '',
        studentNote: payload.studentNote || '',
        evidenceImage: payload.evidenceImage || null,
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
        duplicateOfTokenId: payload.duplicateOfTokenId || null,
        duplicateReason: payload.duplicateReason || null,
        riskLevel,
        urgentAlert: riskLevel === 3,
        category: payload.category,
        confidenceScore: Math.round(Number(payload.confidenceScore || 85)),
        evidenceExcerpt: payload.evidenceExcerpt || '',
        detectedSignals: payload.detectedSignals || '',
        legalPsychImpact: payload.legalPsychImpact || '',
        psychologicalFirstAid: payload.psychologicalFirstAid || '',
        actionableSteps: Array.isArray(payload.actionableSteps) ? payload.actionableSteps : [],
        status: 'pending',
      });

      const seedMessages = [];
      const initialStudentText = (payload.studentNote || '').trim();
      if (initialStudentText) {
        seedMessages.push({
          tokenId,
          senderRole: 'STUDENT',
          senderLabel: 'Học sinh (Ẩn danh)',
          content: initialStudentText,
        });
      }

      if (payload.psychologicalFirstAid && payload.psychologicalFirstAid.trim()) {
        seedMessages.push({
          tokenId,
          senderRole: 'AI',
          senderLabel: 'Trợ lý AI Sơ cứu 24/7',
          content: payload.psychologicalFirstAid.trim(),
        });
      }

      if (seedMessages.length > 0) {
        await MessageModel.insertMany(seedMessages);
      }

      return sanitizeReport(doc);
    },

    async getReportWithMessages(rawTokenId) {
      const tokenId = String(rawTokenId || '').trim().toUpperCase();
      if (!TOKEN_ID_REGEX.test(tokenId)) return null;
      const reportDoc = await ReportModel.findOne({ tokenId }).lean();
      if (!reportDoc) return null;
      const msgDocs = await MessageModel.find({ tokenId }).sort({ createdAt: 1, _id: 1 }).lean();
      return {
        report: sanitizeReport(reportDoc),
        messages: msgDocs.map(sanitizeMessage),
      };
    },

    async addMessage(rawTokenId, senderRole, content, optionsArg = {}) {
      const tokenId = String(rawTokenId || '').trim().toUpperCase();
      if (!ALLOWED_MESSAGE_ROLES.includes(senderRole)) {
        throw new Error('Vai trò người gửi tin nhắn không hợp lệ.');
      }

      const report = await ReportModel.findOne({ tokenId });
      if (!report) return null;

      const msgDoc = await MessageModel.create({
        tokenId,
        senderRole,
        senderLabel: defaultLabelForRole(senderRole, optionsArg.senderLabel),
        content: String(content || '').trim(),
      });

      if (senderRole === 'COUNSELOR' && report.status === 'pending') {
        report.status = 'in_progress';
        if (optionsArg.counselorUsername) {
          report.assignedCounselor = optionsArg.counselorUsername;
        }
        await report.save();
      } else {
        await ReportModel.updateOne({ tokenId }, { $set: { updatedAt: new Date() } });
      }

      const updatedReport = await ReportModel.findOne({ tokenId }).lean();
      return {
        message: sanitizeMessage(msgDoc),
        status: updatedReport.status,
        assignedCounselor: updatedReport.assignedCounselor || null,
        updatedAt:
          updatedReport.updatedAt instanceof Date
            ? updatedReport.updatedAt.toISOString()
            : updatedReport.updatedAt,
      };
    },

    async updateReportStatus(rawTokenId, newStatus, counselorUsername = null) {
      const tokenId = String(rawTokenId || '').trim().toUpperCase();
      if (!ALLOWED_STATUSES.includes(newStatus)) {
        throw new Error('Trạng thái xử lý không hợp lệ.');
      }
      const update = { status: newStatus };
      if (counselorUsername && newStatus !== 'pending') {
        update.assignedCounselor = counselorUsername;
      }
      const updated = await ReportModel.findOneAndUpdate(
        { tokenId },
        { $set: update },
        { returnDocument: 'after' }
      ).lean();
      return updated ? sanitizeReport(updated) : null;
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
            let: { tid: '$tokenId' },
            pipeline: [
              { $match: { $expr: { $eq: ['$tokenId', '$$tid'] } } },
              { $sort: { createdAt: -1, _id: -1 } },
              { $project: { content: 1, createdAt: 1 } },
            ],
            as: 'msgs',
          },
        },
        {
          $project: {
            tokenId: 1,
            gradeLevel: 1,
            textContent: 1,
            ocrText: 1,
            studentNote: 1,
            hasImage: {
              $and: [{ $ne: ['$evidenceImage', null] }, { $ne: ['$evidenceImage', ''] }],
            },
            isDuplicate: 1,
            duplicateOfTokenId: 1,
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
            status: 1,
            assignedCounselor: 1,
            createdAt: 1,
            updatedAt: 1,
            messageCount: { $size: '$msgs' },
            lastMessagePreview: { $ifNull: [{ $arrayElemAt: ['$msgs.content', 0] }, ''] },
          },
        },
      ]);

      return rows.map((row) => ({
        tokenId: row.tokenId,
        gradeLevel: row.gradeLevel || 'ANONYMOUS',
        textContent: row.textContent || '',
        ocrText: row.ocrText || '',
        studentNote: row.studentNote || '',
        hasImage: Boolean(row.hasImage),
        isDuplicate: Boolean(row.isDuplicate),
        duplicateOfTokenId: row.duplicateOfTokenId || null,
        duplicateReason: row.duplicateReason || null,
        imagePhash: row.imagePhash || null,
        authenticityScore:
          row.authenticityScore !== undefined && row.authenticityScore !== null
            ? Number(row.authenticityScore)
            : 100,
        suspectedAiOrEdited: Boolean(row.suspectedAiOrEdited),
        forensicsReasons: Array.isArray(row.forensicsReasons) ? row.forensicsReasons : [],
        riskLevel: Number(row.riskLevel),
        urgentAlert: Boolean(row.urgentAlert || Number(row.riskLevel) === 3),
        category: row.category,
        confidenceScore: Number(row.confidenceScore || 0),
        evidenceExcerpt: row.evidenceExcerpt || '',
        detectedSignals: row.detectedSignals || '',
        legalPsychImpact: row.legalPsychImpact || '',
        status: row.status,
        assignedCounselor: row.assignedCounselor || null,
        messageCount: Number(row.messageCount || 0),
        lastMessagePreview: row.lastMessagePreview || '',
        createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
        updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : row.updatedAt,
      }));
    },

    async findRecentForDeduplication(limit = 200) {
      return ReportModel.find(
        {},
        {
          tokenId: 1,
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
    },

    async getAnalytics() {
      const [statusAgg, riskAgg, catAgg, totalMessages, urgentActiveCount, duplicateCount] =
        await Promise.all([
          ReportModel.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
          ReportModel.aggregate([{ $group: { _id: '$riskLevel', count: { $sum: 1 } } }]),
          ReportModel.aggregate([
            { $group: { _id: '$category', count: { $sum: 1 } } },
            { $sort: { count: -1, _id: 1 } },
          ]),
          MessageModel.countDocuments(),
          ReportModel.countDocuments({ riskLevel: 3, status: { $ne: 'resolved' } }),
          ReportModel.countDocuments({ isDuplicate: true }),
        ]);

      const byStatus = { pending: 0, in_progress: 0, resolved: 0 };
      let total = 0;
      for (const row of statusAgg) {
        if (Object.hasOwn(byStatus, row._id)) {
          byStatus[row._id] = row.count;
        }
        total += row.count;
      }

      const byRisk = { 1: 0, 2: 0, 3: 0 };
      for (const row of riskAgg) {
        const key = String(row._id);
        if (Object.hasOwn(byRisk, key)) {
          byRisk[key] = row.count;
        }
      }

      const byCategory = catAgg.map((row) => ({
        category: row._id,
        count: row.count,
      }));

      return {
        total,
        totalMessages,
        urgentActiveCount,
        duplicateCount,
        byStatus,
        byRisk,
        byCategory,
      };
    },

    async getDashboardData({ status, riskLevel } = {}) {
      const [reports, analytics] = await Promise.all([
        repo.listReportsPrioritized({ status, riskLevel }),
        repo.getAnalytics(),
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

    async createUser({ username, passwordHash, fullName, role = 'COUNSELOR', createdBy = 'SYSTEM' }) {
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
        ((updates.isActive === false) || (updates.role && updates.role !== 'SUPER_ADMIN'));

      if (willLoseActiveAdmin) {
        const otherActiveAdmins = await UserModel.countDocuments({
          _id: { $ne: target._id },
          role: 'SUPER_ADMIN',
          isActive: true,
        });
        if (otherActiveAdmins === 0) {
          const err = new Error('Không thể khóa hoặc hạ quyền Tổ trưởng (SUPER_ADMIN) hoạt động cuối cùng.');
          err.status = 400;
          err.code = 'LAST_ADMIN_PROTECTION';
          throw err;
        }
      }

      if (updates.fullName !== undefined) target.fullName = String(updates.fullName).trim();
      if (updates.role !== undefined) target.role = updates.role;
      if (updates.isActive !== undefined) target.isActive = Boolean(updates.isActive);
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

    async updateUserPassword(id, passwordHash) {
      if (!mongoose.Types.ObjectId.isValid(id)) return null;
      const updated = await UserModel.findByIdAndUpdate(
        id,
        { $set: { passwordHash } },
        { returnDocument: 'after' }
      ).lean();
      return updated ? sanitizeUser(updated) : null;
    },

    async updateUserLastLogin(id) {
      if (!mongoose.Types.ObjectId.isValid(id)) return;
      await UserModel.updateOne({ _id: id }, { $set: { lastLogin: new Date() } });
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

    async close() {
      await mongoose.disconnect();
    },
  };

  return repo;
}

/**
 * Kho lưu trữ in-memory phục vụ kiểm thử tự động offline (vẫn kiểm tra hợp lệ bằng Mongoose Schema thật).
 * Tuyệt đối KHÔNG chứa dữ liệu giả (Zero Mock Data).
 */
function createMemoryDatabase() {
  const reports = new Map();
  const messages = [];
  const users = new Map();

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

  function nextTokenId() {
    for (let i = 0; i < 12; i += 1) {
      const candidate = generateTokenId(8);
      if (!reports.has(candidate)) return candidate;
    }
    throw new Error('Không thể cấp mã tra cứu duy nhất.');
  }

  const memRepo = {
    mode: 'memory-mongoose-validated',

    async ping() {
      return true;
    },

    async createReport(payload) {
      const tokenId = nextTokenId();
      const riskLevel = Number(payload.riskLevel);
      const now = new Date();
      const docData = {
        tokenId,
        gradeLevel: ALLOWED_GRADES.includes(payload.gradeLevel) ? payload.gradeLevel : 'ANONYMOUS',
        textContent: payload.textContent || '',
        ocrText: payload.ocrText || '',
        studentNote: payload.studentNote || '',
        evidenceImage: payload.evidenceImage || null,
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
        duplicateOfTokenId: payload.duplicateOfTokenId || null,
        duplicateReason: payload.duplicateReason || null,
        riskLevel,
        urgentAlert: riskLevel === 3,
        category: payload.category,
        confidenceScore: Math.round(Number(payload.confidenceScore || 85)),
        evidenceExcerpt: payload.evidenceExcerpt || '',
        detectedSignals: payload.detectedSignals || '',
        legalPsychImpact: payload.legalPsychImpact || '',
        psychologicalFirstAid: payload.psychologicalFirstAid || '',
        actionableSteps: Array.isArray(payload.actionableSteps) ? payload.actionableSteps : [],
        status: 'pending',
        assignedCounselor: null,
        createdAt: now,
        updatedAt: now,
      };
      await validateWithModel(ReportModel, docData);
      reports.set(tokenId, docData);

      const initialStudentText = (payload.studentNote || '').trim();
      if (initialStudentText) {
        const mDoc = {
          _id: new mongoose.Types.ObjectId().toString(),
          tokenId,
          senderRole: 'STUDENT',
          senderLabel: 'Học sinh (Ẩn danh)',
          content: initialStudentText,
          createdAt: new Date(now.getTime()),
        };
        await validateWithModel(MessageModel, mDoc);
        messages.push(mDoc);
      }

      if (payload.psychologicalFirstAid && payload.psychologicalFirstAid.trim()) {
        const aiMsg = {
          _id: new mongoose.Types.ObjectId().toString(),
          tokenId,
          senderRole: 'AI',
          senderLabel: 'Trợ lý AI Sơ cứu 24/7',
          content: payload.psychologicalFirstAid.trim(),
          createdAt: new Date(now.getTime() + 1),
        };
        await validateWithModel(MessageModel, aiMsg);
        messages.push(aiMsg);
      }

      return sanitizeReport(docData);
    },

    async getReportWithMessages(rawTokenId) {
      const tokenId = String(rawTokenId || '').trim().toUpperCase();
      if (!TOKEN_ID_REGEX.test(tokenId)) return null;
      const doc = reports.get(tokenId);
      if (!doc) return null;
      const thread = messages
        .filter((m) => m.tokenId === tokenId)
        .sort((a, b) => a.createdAt - b.createdAt)
        .map(sanitizeMessage);
      return { report: sanitizeReport(doc), messages: thread };
    },

    async addMessage(rawTokenId, senderRole, content, optionsArg = {}) {
      const tokenId = String(rawTokenId || '').trim().toUpperCase();
      if (!ALLOWED_MESSAGE_ROLES.includes(senderRole)) {
        throw new Error('Vai trò tin nhắn không hợp lệ.');
      }
      const doc = reports.get(tokenId);
      if (!doc) return null;
      const now = new Date();
      const msg = {
        _id: new mongoose.Types.ObjectId().toString(),
        tokenId,
        senderRole,
        senderLabel: defaultLabelForRole(senderRole, optionsArg.senderLabel),
        content: String(content || '').trim(),
        createdAt: now,
      };
      await validateWithModel(MessageModel, msg);
      messages.push(msg);

      if (senderRole === 'COUNSELOR' && doc.status === 'pending') {
        doc.status = 'in_progress';
        if (optionsArg.counselorUsername) {
          doc.assignedCounselor = optionsArg.counselorUsername;
        }
      }
      doc.updatedAt = now;

      return {
        message: sanitizeMessage(msg),
        status: doc.status,
        assignedCounselor: doc.assignedCounselor,
        updatedAt: doc.updatedAt.toISOString(),
      };
    },

    async updateReportStatus(rawTokenId, newStatus, counselorUsername = null) {
      const tokenId = String(rawTokenId || '').trim().toUpperCase();
      if (!ALLOWED_STATUSES.includes(newStatus)) {
        throw new Error('Trạng thái không hợp lệ.');
      }
      const doc = reports.get(tokenId);
      if (!doc) return null;
      doc.status = newStatus;
      if (counselorUsername && newStatus !== 'pending') {
        doc.assignedCounselor = counselorUsername;
      }
      doc.updatedAt = new Date();
      return sanitizeReport(doc);
    },

    async listReportsPrioritized({ status, riskLevel } = {}) {
      const parsedRisk = Number(riskLevel);
      const validStatus = status && ALLOWED_STATUSES.includes(String(status).toLowerCase())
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
          const thread = messages.filter((m) => m.tokenId === r.tokenId);
          const lastMsg = thread[thread.length - 1];
          return {
            ...sanitizeReport(r, { includeImage: false }),
            messageCount: thread.length,
            lastMessagePreview: lastMsg ? lastMsg.content : '',
          };
        });
    },

    async findRecentForDeduplication(limit = 200) {
      return Array.from(reports.values())
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, limit);
    },

    async getAnalytics() {
      const byStatus = { pending: 0, in_progress: 0, resolved: 0 };
      const byRisk = { 1: 0, 2: 0, 3: 0 };
      const catCounts = new Map();
      let urgentActiveCount = 0;
      let duplicateCount = 0;

      for (const r of reports.values()) {
        if (Object.hasOwn(byStatus, r.status)) byStatus[r.status] += 1;
        if (Object.hasOwn(byRisk, String(r.riskLevel))) byRisk[String(r.riskLevel)] += 1;
        catCounts.set(r.category, (catCounts.get(r.category) || 0) + 1);
        if (r.riskLevel === 3 && r.status !== 'resolved') urgentActiveCount += 1;
        if (r.isDuplicate) duplicateCount += 1;
      }

      const byCategory = Array.from(catCounts.entries())
        .map(([category, count]) => ({ category, count }))
        .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));

      return {
        total: reports.size,
        totalMessages: messages.length,
        urgentActiveCount,
        duplicateCount,
        byStatus,
        byRisk,
        byCategory,
      };
    },

    async getDashboardData({ status, riskLevel } = {}) {
      const [dashReports, analytics] = await Promise.all([
        memRepo.listReportsPrioritized({ status, riskLevel }),
        memRepo.getAnalytics(),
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
      const created = await this.createUser({
        username: cleanUser,
        passwordHash,
        fullName,
        role: 'SUPER_ADMIN',
        createdBy: 'SYSTEM',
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

    async createUser({ username, passwordHash, fullName, role = 'COUNSELOR', createdBy = 'SYSTEM' }) {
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
        ((updates.isActive === false) || (updates.role && updates.role !== 'SUPER_ADMIN'));

      if (willLoseActiveAdmin) {
        const otherActive = Array.from(users.values()).filter(
          (other) => other._id !== u._id && other.role === 'SUPER_ADMIN' && other.isActive
        );
        if (otherActive.length === 0) {
          const err = new Error('Không thể khóa hoặc hạ quyền Tổ trưởng (SUPER_ADMIN) hoạt động cuối cùng.');
          err.status = 400;
          err.code = 'LAST_ADMIN_PROTECTION';
          throw err;
        }
      }

      if (updates.fullName !== undefined) u.fullName = String(updates.fullName).trim();
      if (updates.role !== undefined) u.role = updates.role;
      if (updates.isActive !== undefined) u.isActive = Boolean(updates.isActive);
      u.updatedAt = new Date();
      await validateWithModel(UserModel, u);
      return sanitizeUser(u);
    },

    async updateUserPassword(id, passwordHash) {
      const u = users.get(String(id));
      if (!u) return null;
      u.passwordHash = passwordHash;
      u.updatedAt = new Date();
      return sanitizeUser(u);
    },

    async updateUserLastLogin(id) {
      const u = users.get(String(id));
      if (u) u.lastLogin = new Date();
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

    async close() {
      reports.clear();
      messages.length = 0;
      users.clear();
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
      console.log('[MongoDB] Kết nối & đồng bộ chỉ mục thành công (reports, messages, users).');
      console.log(
        `[MongoDB] Dữ liệu hiện có: reports=${analytics.total}, messages=${analytics.totalMessages}`
      );
      if (seedRes.seeded) {
        console.log(`[MongoDB] Đã khởi tạo tài khoản SUPER_ADMIN mặc định: ${seedRes.user.username}`);
      } else if (seedRes.user) {
        console.log(`[MongoDB] Đã tồn tại SUPER_ADMIN: ${seedRes.user.username}`);
      } else {
        console.log('[MongoDB] Lưu ý: Chưa cấu hình DEFAULT_ADMIN_USER / DEFAULT_ADMIN_PASS nên chưa seed SUPER_ADMIN.');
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
  sanitizeMessage,
  sanitizeUser,
};
