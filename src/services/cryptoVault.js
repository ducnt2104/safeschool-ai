'use strict';

const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const nativeCore = require('./nativeCore');

const TOKEN_PREFIX = 'SS';
const CROCKFORD_SAFE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // 31 ký tự (loại bỏ 0, O, 1, I, L)
const TOKEN_ID_REGEX = /^SS-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}(?:-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}){4,5}$/;
const CASE_CODE_REGEX = /^CASE-\d{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4,8}$/;
const PIN_REGEX = /^\d{4,6}$/;

const BCRYPT_ROUNDS = 10;
const REJECTION_LIMIT = 248; // 31 * 8 = 248 (loại bỏ modulo bias khi lấy mẫu byte 0..255)
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

let warnedMissingPepper = false;
let warnedMissingDek = false;

function sampleCrockfordChars(length) {
  let out = '';
  while (out.length < length) {
    const needed = length - out.length;
    const buf = crypto.randomBytes(Math.max(16, needed * 2));
    for (let i = 0; i < buf.length && out.length < length; i += 1) {
      const byte = buf[i];
      if (byte < REJECTION_LIMIT) {
        out += CROCKFORD_SAFE_ALPHABET[byte % CROCKFORD_SAFE_ALPHABET.length];
      }
    }
  }
  return out;
}

/**
 * Chuẩn hóa Token ID do học sinh nhập (loại bỏ khoảng trắng/dấu gạch nối, viết hoa, kiểm tra bảng chữ cái Crockford-safe).
 * Trả về chuỗi chuẩn SS-XXXX-XXXX-XXXX-XXXX-XXXX (hoặc 6 nhóm cho 24 ký tự), hoặc null nếu sai định dạng.
 */
function canonicalizeToken(raw) {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  if (!upper.startsWith(TOKEN_PREFIX)) return null;

  const rest = upper.slice(TOKEN_PREFIX.length).replace(/[\s-]+/g, '');
  if (rest.length !== 20 && rest.length !== 24) return null;
  if (!/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]+$/.test(rest)) return null;

  const groups = [];
  for (let i = 0; i < rest.length; i += 4) {
    groups.push(rest.slice(i, i + 4));
  }
  return `${TOKEN_PREFIX}-${groups.join('-')}`;
}

/**
 * Sinh Token ID mật mã học 100-bit entropy (SS-XXXX-XXXX-XXXX-XXXX-XXXX).
 * Ưu tiên CSPRNG từ Rust nativeCore (getrandom), tự động fallback sang Node crypto.randomBytes rejection sampling.
 */
function generateCryptographicToken(groups = 5, groupLen = 4) {
  if (typeof nativeCore?.generateSecureTokenNative === 'function') {
    try {
      const nativeToken = nativeCore.generateSecureTokenNative(groups, groupLen);
      const canon = canonicalizeToken(nativeToken);
      if (canon) return canon;
    } catch {
      // Fallback sang Node CSPRNG bên dưới
    }
  }

  const safeGroups = Math.max(4, Math.min(8, Math.floor(Number(groups) || 5)));
  const safeGroupLen = Math.max(4, Math.min(6, Math.floor(Number(groupLen) || 4)));
  const parts = [];
  for (let i = 0; i < safeGroups; i += 1) {
    parts.push(sampleCrockfordChars(safeGroupLen));
  }
  return `${TOKEN_PREFIX}-${parts.join('-')}`;
}

/**
 * Sinh mã hồ sơ nội bộ dành riêng cho Tổ Tư vấn (CASE-YYYY-XXXXXX), tách rời hoàn toàn khỏi Token ID bí mật.
 */
function generateCaseCode(year = new Date().getUTCFullYear()) {
  const safeYear = Number.isInteger(Number(year)) ? Number(year) : new Date().getUTCFullYear();
  return `CASE-${safeYear}-${sampleCrockfordChars(6)}`;
}

function deriveKey32(rawInput, domainLabel, onMissingFallbackWarn) {
  if (Buffer.isBuffer(rawInput) && rawInput.length === 32) {
    return rawInput;
  }

  const raw = String(rawInput || '').trim();
  if (raw) {
    if (/^[0-9a-f]{64}$/i.test(raw)) {
      return Buffer.from(raw, 'hex');
    }
    if (/^[A-Za-z0-9+/]{43}=$/.test(raw) || /^[A-Za-z0-9+/]{44}$/.test(raw)) {
      const b = Buffer.from(raw, 'base64');
      if (b.length === 32) return b;
    }
    return crypto.createHash('sha256').update(`${domainLabel}:${raw}`, 'utf8').digest();
  }

  if (typeof onMissingFallbackWarn === 'function') {
    onMissingFallbackWarn();
  }
  const fallbackSeed = String(process.env.JWT_SECRET || 'safeschool-dev-fallback-secret-2026');
  return crypto.createHash('sha256').update(`${domainLabel}:fallback:${fallbackSeed}`, 'utf8').digest();
}

function resolveTokenPepper(explicit) {
  const raw = explicit !== undefined ? explicit : process.env.TOKEN_PEPPER;
  return deriveKey32(raw, 'safeschool-token-pepper-v1', () => {
    if (process.env.NODE_ENV === 'production' && !warnedMissingPepper) {
      warnedMissingPepper = true;
      console.warn('[SafeSchool CryptoVault] Cảnh báo: TOKEN_PEPPER chưa được cấu hình trong production.');
    }
  });
}

function resolveDataEncryptionKey(explicit) {
  const raw = explicit !== undefined ? explicit : process.env.DATA_ENCRYPTION_KEY;
  return deriveKey32(raw, 'safeschool-data-encryption-key-v1', () => {
    if (process.env.NODE_ENV === 'production' && !warnedMissingDek) {
      warnedMissingDek = true;
      console.warn('[SafeSchool CryptoVault] Cảnh báo: DATA_ENCRYPTION_KEY chưa được cấu hình trong production.');
    }
  });
}

function ensureKeyBuffer32(keyOrPassphrase, resolver) {
  if (Buffer.isBuffer(keyOrPassphrase) && keyOrPassphrase.length === 32) {
    return keyOrPassphrase;
  }
  return resolver(keyOrPassphrase);
}

/**
 * Băm một chiều Token ID bằng HMAC-SHA256(pepper, canonicalToken) -> 64 ký tự hex.
 */
function computeTokenHash(rawToken, pepper) {
  const canonical = canonicalizeToken(rawToken);
  if (!canonical) return null;
  const pepperBuf = ensureKeyBuffer32(pepper, resolveTokenPepper);
  return crypto.createHmac('sha256', pepperBuf).update(canonical, 'utf8').digest('hex');
}

/**
 * So sánh constant-time 2 chuỗi hex 32-byte (64 ký tự hex) chống side-channel timing attack.
 */
function timingSafeEqualHex(hexA, hexB) {
  if (typeof hexA !== 'string' || typeof hexB !== 'string') return false;
  if (!/^[0-9a-f]{64}$/i.test(hexA) || !/^[0-9a-f]{64}$/i.test(hexB)) return false;
  const bufA = Buffer.from(hexA, 'hex');
  const bufB = Buffer.from(hexB, 'hex');
  if (bufA.length !== 32 || bufB.length !== 32) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function hashPin(pin) {
  const cleanPin = String(pin ?? '').trim();
  if (!PIN_REGEX.test(cleanPin)) {
    const err = new Error('Mã bảo mật phải gồm 4 đến 6 chữ số.');
    err.status = 400;
    err.code = 'INVALID_PIN';
    throw err;
  }
  return bcrypt.hash(cleanPin, BCRYPT_ROUNDS);
}

async function verifyPin(pin, pinHash) {
  const cleanPin = String(pin ?? '').trim();
  if (!PIN_REGEX.test(cleanPin) || !pinHash || typeof pinHash !== 'string') {
    return false;
  }
  return bcrypt.compare(cleanPin, pinHash);
}

/**
 * Băm mù 16-char hex cho từng shingle trùng lặp văn bản để không lộ từ khóa rõ trong DB.
 */
function computeBlindTokenIndex(token, pepper) {
  const pepperBuf = ensureKeyBuffer32(pepper, resolveTokenPepper);
  return crypto
    .createHmac('sha256', pepperBuf)
    .update(`blind:${String(token || '')}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

/**
 * Mã hóa AES-256-GCM tại nơi lưu trữ (IV ngẫu nhiên 12-byte/trường + AuthTag 16-byte + AAD tùy chọn).
 * Giữ nguyên chuỗi rỗng '' / null / undefined.
 */
function encryptText(plaintext, key32, aad = '') {
  if (plaintext === null || plaintext === undefined || plaintext === '') {
    return plaintext;
  }
  const str = String(plaintext);
  if (str === '') return '';

  const keyBuf = ensureKeyBuffer32(key32, resolveDataEncryptionKey);
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  const aadStr = String(aad || '');
  if (aadStr.length > 0) {
    cipher.setAAD(Buffer.from(aadStr, 'utf8'));
  }

  const ciphertext = Buffer.concat([cipher.update(str, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('base64')}:${authTag.toString('base64')}:${ciphertext.toString('base64')}`;
}

/**
 * Giải mã AES-256-GCM; tự động tương thích dữ liệu thuần cũ nếu chưa có tiền tố enc:v1:.
 */
function decryptText(value, key32, aad = '') {
  if (value === null || value === undefined || value === '') {
    return value;
  }
  const str = String(value);
  if (!str.startsWith('enc:v1:')) {
    return str;
  }

  const parts = str.split(':');
  if (parts.length !== 5) {
    throw new Error('Dữ liệu mã hóa không đúng định dạng enc:v1.');
  }

  const iv = Buffer.from(parts[2], 'base64');
  const authTag = Buffer.from(parts[3], 'base64');
  const ciphertext = Buffer.from(parts[4], 'base64');
  if (iv.length !== GCM_IV_BYTES || authTag.length !== GCM_TAG_BYTES) {
    throw new Error('IV hoặc AuthTag AES-256-GCM không hợp lệ.');
  }

  const keyBuf = ensureKeyBuffer32(key32, resolveDataEncryptionKey);
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
  const aadStr = String(aad || '');
  if (aadStr.length > 0) {
    decipher.setAAD(Buffer.from(aadStr, 'utf8'));
  }
  decipher.setAuthTag(authTag);

  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function encryptStringArray(arr, key32, aad = '') {
  if (!Array.isArray(arr)) return [];
  return arr.map((item) => encryptText(String(item ?? ''), key32, aad));
}

function decryptStringArray(arr, key32, aad = '') {
  if (!Array.isArray(arr)) return [];
  return arr.map((item) => decryptText(item, key32, aad));
}

function canonicalJsonValue(val) {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  if (Array.isArray(val)) return val.map(canonicalJsonValue);
  if (typeof val === 'object') {
    const out = {};
    for (const k of Object.keys(val).sort()) {
      if (val[k] !== undefined) {
        out[k] = canonicalJsonValue(val[k]);
      }
    }
    return out;
  }
  return val;
}

function buildCanonicalEvidencePayload({ report = {}, messages = [], sealedAt, sealedReason }) {
  const isoSealedAt = sealedAt instanceof Date ? sealedAt.toISOString() : String(sealedAt || '');
  const canonicalReport = {
    caseCode: String(report.caseCode || ''),
    gradeLevel: String(report.gradeLevel || 'ANONYMOUS'),
    textContent: String(report.textContent || ''),
    ocrText: String(report.ocrText || ''),
    studentNote: String(report.studentNote || ''),
    hasImage: Boolean(report.hasImage || report.evidenceImage),
    imageHash: report.imageHash || null,
    riskLevel: Number(report.riskLevel || 1),
    category: String(report.category || ''),
    evidenceExcerpt: String(report.evidenceExcerpt || ''),
    detectedSignals: String(report.detectedSignals || ''),
    legalPsychImpact: String(report.legalPsychImpact || ''),
    psychologicalFirstAid: String(report.psychologicalFirstAid || ''),
    actionableSteps: Array.isArray(report.actionableSteps)
      ? report.actionableSteps.map((s) => String(s || ''))
      : [],
    createdAt: report.createdAt ? new Date(report.createdAt).toISOString() : '',
  };

  const canonicalMessages = (Array.isArray(messages) ? messages : [])
    .slice()
    .sort((a, b) => {
      const ta = new Date(a.createdAt || 0).getTime();
      const tb = new Date(b.createdAt || 0).getTime();
      if (ta !== tb) return ta - tb;
      return String(a.id || a._id || '').localeCompare(String(b.id || b._id || ''));
    })
    .map((m) => ({
      senderRole: String(m.senderRole || ''),
      senderLabel: String(m.senderLabel || ''),
      content: String(m.content || ''),
      createdAt: m.createdAt ? new Date(m.createdAt).toISOString() : '',
    }));

  return JSON.stringify(
    canonicalJsonValue({
      v: 1,
      report: canonicalReport,
      messages: canonicalMessages,
      sealedAt: isoSealedAt,
      sealedReason: String(sealedReason || ''),
    })
  );
}

function computeEvidenceIntegrityHash({ report, messages, sealedAt, sealedReason, pepper }) {
  const secretPepper = resolveTokenPepper(pepper);
  const canonicalPayload = buildCanonicalEvidencePayload({
    report,
    messages,
    sealedAt,
    sealedReason,
  });
  return crypto
    .createHash('sha256')
    .update(canonicalPayload, 'utf8')
    .update('|')
    .update(secretPepper, 'utf8')
    .digest('hex');
}

function verifyEvidenceIntegrityHash({
  expectedHash,
  report,
  messages,
  sealedAt,
  sealedReason,
  pepper,
}) {
  const expected = String(expectedHash || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) return false;
  const computed = computeEvidenceIntegrityHash({
    report,
    messages,
    sealedAt,
    sealedReason,
    pepper,
  });
  return timingSafeEqualHex(expected, computed);
}

module.exports = {
  TOKEN_PREFIX,
  CROCKFORD_SAFE_ALPHABET,
  TOKEN_ID_REGEX,
  CASE_CODE_REGEX,
  PIN_REGEX,
  canonicalizeToken,
  generateCryptographicToken,
  generateCaseCode,
  resolveTokenPepper,
  resolveDataEncryptionKey,
  computeTokenHash,
  timingSafeEqualHex,
  hashPin,
  verifyPin,
  computeBlindTokenIndex,
  encryptText,
  decryptText,
  encryptStringArray,
  decryptStringArray,
  computeEvidenceIntegrityHash,
  verifyEvidenceIntegrityHash,
};
