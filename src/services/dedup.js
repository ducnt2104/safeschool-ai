'use strict';

const crypto = require('node:crypto');
const sharp = require('sharp');
const nativeCore = require('./nativeCore');
const { computeBlindTokenIndex } = require('./cryptoVault');

const DEFAULT_DHASH_THRESHOLD = 6; // <= 6/64 bits (~90.6% visual similarity)
const DEFAULT_PHASH_THRESHOLD = 8; // <= 8/64 bits DCT pHash similarity
const DEFAULT_SIMHASH_THRESHOLD = 4; // <= 4/64 bits SimHash text similarity
const DEFAULT_JACCARD_THRESHOLD = 0.85;
const DEFAULT_COSINE_THRESHOLD = 0.88;
const HEX16_RE = /^[0-9a-f]{16}$/i;

function computeSha256(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/**
 * Chuẩn hóa văn bản tiếng Việt / tiếng Anh trước khi băm và so sánh trùng lặp.
 */
function normalizeText(rawText) {
  return String(rawText || '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function computeContentHash(rawText, pepper = null) {
  const normalized = normalizeText(rawText);
  if (!normalized) return '';
  if (pepper) {
    const pepperBuf = Buffer.isBuffer(pepper) ? pepper : Buffer.from(String(pepper), 'utf8');
    return crypto.createHmac('sha256', pepperBuf).update(normalized, 'utf8').digest('hex');
  }
  return computeSha256(normalized);
}

function blindTokens(tokens, pepper) {
  if (!Array.isArray(tokens) || tokens.length === 0) return [];
  if (!pepper) return tokens;
  return tokens.map((t) => computeBlindTokenIndex(t, pepper));
}

/**
 * Tách từ unigram + bigram từ chuỗi đã chuẩn hóa để tăng độ nhạy phát hiện spam/báo cáo lặp.
 * Khi truyền options.pepper, băm mù từng shingle bằng HMAC-SHA256 (không lưu từ khóa rõ vào DB).
 */
function tokenizeText(rawText, options = {}) {
  const normalized = normalizeText(rawText);
  if (!normalized) return [];
  const words = normalized.split(' ').filter(Boolean);
  const tokens = [...words];
  for (let i = 0; i < words.length - 1; i += 1) {
    tokens.push(`${words[i]}_${words[i + 1]}`);
  }
  if (options && options.pepper) {
    return blindTokens(tokens, options.pepper);
  }
  return tokens;
}

function jaccardSimilarity(tokensA, tokensB) {
  if (!tokensA?.length || !tokensB?.length) return 0;
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let intersection = 0;
  for (const t of setA) {
    if (setB.has(t)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function cosineSimilarity(tokensA, tokensB) {
  if (!tokensA?.length || !tokensB?.length) return 0;
  const tfA = new Map();
  const tfB = new Map();
  for (const t of tokensA) tfA.set(t, (tfA.get(t) || 0) + 1);
  for (const t of tokensB) tfB.set(t, (tfB.get(t) || 0) + 1);

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [term, countA] of tfA.entries()) {
    normA += countA * countA;
    if (tfB.has(term)) {
      dot += countA * tfB.get(term);
    }
  }
  for (const countB of tfB.values()) {
    normB += countB * countB;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Tính 64-bit SimHash (16 ký tự hex) từ văn bản đã chuẩn hóa thông qua Rust nativeCore (có fallback JS).
 */
function jsSimhash64(normalized) {
  const tokens = normalized.split(' ').filter(Boolean);
  if (tokens.length === 0) return '0000000000000000';
  const weights = new Array(64).fill(0);
  for (const token of tokens) {
    const digest = crypto.createHash('sha256').update(token).digest();
    const hi = digest.readUInt32BE(0);
    const lo = digest.readUInt32BE(4);
    for (let b = 0; b < 32; b += 1) {
      weights[b] += (lo >>> b) & 1 ? 1 : -1;
      weights[32 + b] += (hi >>> b) & 1 ? 1 : -1;
    }
  }
  let out = 0n;
  for (let b = 63; b >= 0; b -= 1) {
    out = (out << 1n) | (weights[b] > 0 ? 1n : 0n);
  }
  return out.toString(16).padStart(16, '0');
}

function computeSimhash64(rawText) {
  const normalized = normalizeText(rawText);
  if (!normalized) return '0000000000000000';
  if (typeof nativeCore.computeSimhash64 === 'function') {
    try {
      const hex = nativeCore.computeSimhash64(normalized);
      if (HEX16_RE.test(String(hex || ''))) {
        return String(hex).toLowerCase();
      }
    } catch {
      // Fallback sang JS nếu native lỗi
    }
  }
  return jsSimhash64(normalized);
}

/**
 * Tính Perceptual Difference Hash (dHash 64-bit) cho ảnh (ưu tiên Rust nativeCore, fallback Sharp 9x8 grayscale).
 */
async function computeImageDHash(imageBuffer) {
  if (!imageBuffer || imageBuffer.length === 0) return null;
  if (typeof nativeCore.inspectAndHashImage === 'function') {
    try {
      const inspected = await nativeCore.inspectAndHashImage(imageBuffer);
      if (inspected?.dhash && HEX16_RE.test(String(inspected.dhash))) {
        return String(inspected.dhash).toLowerCase();
      }
    } catch {
      // Fallback sang Sharp bên dưới
    }
  }

  const { data } = await sharp(imageBuffer)
    .grayscale()
    .resize(9, 8, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true });

  let bits = 0n;
  for (let row = 0; row < 8; row += 1) {
    const rowOffset = row * 9;
    for (let col = 0; col < 8; col += 1) {
      const left = data[rowOffset + col];
      const right = data[rowOffset + col + 1];
      bits = (bits << 1n) | (left < right ? 1n : 0n);
    }
  }
  return bits.toString(16).padStart(16, '0');
}

/**
 * Tính Perceptual DCT Hash (pHash 64-bit) cho ảnh thông qua Rust nativeCore.
 */
async function computeImagePHash(imageBuffer) {
  if (!imageBuffer || imageBuffer.length === 0) return null;
  if (typeof nativeCore.inspectAndHashImage === 'function') {
    try {
      const inspected = await nativeCore.inspectAndHashImage(imageBuffer);
      if (inspected?.phash && HEX16_RE.test(String(inspected.phash))) {
        return String(inspected.phash).toLowerCase();
      }
    } catch {
      return null;
    }
  }
  return null;
}

function jsHammingDistanceHex(hexA, hexB) {
  try {
    let diff = BigInt(`0x${hexA}`) ^ BigInt(`0x${hexB}`);
    let dist = 0;
    while (diff > 0n) {
      diff &= diff - 1n;
      dist += 1;
    }
    return dist;
  } catch {
    return Infinity;
  }
}

function hammingDistanceHex(hexA, hexB) {
  if (!HEX16_RE.test(String(hexA || '')) || !HEX16_RE.test(String(hexB || ''))) {
    return Infinity;
  }
  if (typeof nativeCore.hammingDistanceHex === 'function') {
    try {
      const dist = nativeCore.hammingDistanceHex(String(hexA), String(hexB));
      if (Number.isFinite(dist) && dist >= 0) {
        return dist;
      }
    } catch {
      // Fallback sang JS BigInt
    }
  }
  return jsHammingDistanceHex(hexA, hexB);
}

/**
 * Kiểm tra trùng lặp ảnh (SHA-256 + dHash + pHash) trong danh sách báo cáo gần đây.
 */
function findDuplicateImage({ imageHash, imagePerceptualHash, imagePhash, recentReports }) {
  if (!Array.isArray(recentReports) || recentReports.length === 0) {
    return null;
  }

  if (imageHash) {
    const exact = recentReports.find((r) => r.imageHash && r.imageHash === imageHash);
    if (exact) {
      return {
        reason: 'IMAGE_EXACT',
        similarity: 1,
        duplicateOfCaseCode: exact.caseCode || exact.duplicateOfCaseCode || null,
        matchedReport: exact,
      };
    }
  }

  if (imagePerceptualHash || imagePhash) {
    let bestMatch = null;
    let bestDist = Infinity;
    let bestHashType = null;

    for (const report of recentReports) {
      const dDist =
        imagePerceptualHash && report.imagePerceptualHash
          ? hammingDistanceHex(imagePerceptualHash, report.imagePerceptualHash)
          : Infinity;
      const pDist =
        imagePhash && report.imagePhash
          ? hammingDistanceHex(imagePhash, report.imagePhash)
          : Infinity;

      const dMatched = dDist <= DEFAULT_DHASH_THRESHOLD;
      const pMatched = pDist <= DEFAULT_PHASH_THRESHOLD;
      const dualCropMatched = dDist <= 12 && pDist <= 16;
      if (!dMatched && !pMatched && !dualCropMatched) continue;

      const effectiveDist = Math.min(
        dMatched ? dDist : Infinity,
        pMatched ? pDist : Infinity,
        dualCropMatched ? Math.round((dDist + pDist) / 2) : Infinity
      );
      if (effectiveDist < bestDist) {
        bestDist = effectiveDist;
        bestMatch = report;
        bestHashType = dMatched && dDist <= pDist ? 'dhash' : pMatched ? 'phash' : 'dhash+phash';
      }
    }

    if (bestMatch) {
      return {
        reason: 'IMAGE_SIMILAR',
        distance: bestDist,
        hashType: bestHashType,
        similarity: Number(((64 - bestDist) / 64).toFixed(3)),
        duplicateOfCaseCode: bestMatch.caseCode || bestMatch.duplicateOfCaseCode || null,
        matchedReport: bestMatch,
      };
    }
  }

  return null;
}

/**
 * Kiểm tra trùng lặp nội dung văn bản (SHA-256 chuẩn hóa + Jaccard / Cosine Similarity).
 */
function findDuplicateContent({
  combinedText,
  contentHash,
  contentTokens,
  studentNote,
  recentReports,
  pepper,
}) {
  if (!Array.isArray(recentReports) || recentReports.length === 0) {
    return null;
  }

  const normalized = normalizeText(combinedText);
  if (normalized.length < 20) return null;

  const targetHash = contentHash || computeContentHash(normalized, pepper);
  const targetTokens =
    Array.isArray(contentTokens) && contentTokens.length > 0
      ? contentTokens
      : tokenizeText(normalized, pepper ? { pepper } : undefined);

  const hasStudentNoteConstraint = studentNote !== undefined;
  const targetNoteNorm = hasStudentNoteConstraint ? normalizeText(studentNote) : '';

  for (const report of recentReports) {
    if (
      hasStudentNoteConstraint &&
      normalizeText(report.studentNote || '') !== targetNoteNorm
    ) {
      continue;
    }
    if (report.contentHash && report.contentHash === targetHash) {
      return {
        reason: 'TEXT_EXACT',
        similarity: 1,
        duplicateOfCaseCode: report.caseCode || null,
        matchedReport: report,
      };
    }
  }

  if (normalized.length < 20 || targetTokens.length === 0) return null;

  let bestMatch = null;
  let bestScore = 0;
  const targetSimhash = normalized.length >= 25 ? computeSimhash64(normalized) : null;

  for (const report of recentReports) {
    if (
      hasStudentNoteConstraint &&
      normalizeText(report.studentNote || '') !== targetNoteNorm
    ) {
      continue;
    }
    const candidateCombined = [report.textContent, report.studentNote, report.ocrText]
      .filter(Boolean)
      .join('\n')
      .trim();
    const candidateTokens =
      Array.isArray(report.contentTokens) && report.contentTokens.length > 0
        ? report.contentTokens
        : tokenizeText(candidateCombined, pepper ? { pepper } : undefined);
    if (candidateTokens.length === 0) continue;

    const jaccard = jaccardSimilarity(targetTokens, candidateTokens);
    const cosine = cosineSimilarity(targetTokens, candidateTokens);
    let score = Math.max(jaccard, cosine);
    let matched = jaccard >= DEFAULT_JACCARD_THRESHOLD || cosine >= DEFAULT_COSINE_THRESHOLD;

    if (!matched && targetSimhash && candidateTokens.length >= 6) {
      const candidateNorm = normalizeText(candidateCombined);
      if (candidateNorm.length >= 25) {
        const simDist = hammingDistanceHex(targetSimhash, computeSimhash64(candidateNorm));
        if (simDist <= DEFAULT_SIMHASH_THRESHOLD) {
          const simRatio = (64 - simDist) / 64;
          score = Math.max(score, simRatio);
          matched = true;
        }
      }
    }

    if (matched && score > bestScore) {
      bestScore = score;
      bestMatch = report;
    }
  }

  if (bestMatch) {
    return {
      reason: 'TEXT_SIMILAR',
      similarity: Number(bestScore.toFixed(3)),
      duplicateOfCaseCode: bestMatch.caseCode || null,
      matchedReport: bestMatch,
    };
  }

  return null;
}

module.exports = {
  DEFAULT_DHASH_THRESHOLD,
  DEFAULT_PHASH_THRESHOLD,
  DEFAULT_SIMHASH_THRESHOLD,
  DEFAULT_JACCARD_THRESHOLD,
  DEFAULT_COSINE_THRESHOLD,
  computeSha256,
  normalizeText,
  computeContentHash,
  computeSimhash64,
  blindTokens,
  tokenizeText,
  jaccardSimilarity,
  cosineSimilarity,
  computeImageDHash,
  computeImagePHash,
  hammingDistanceHex,
  findDuplicateImage,
  findDuplicateContent,
};
