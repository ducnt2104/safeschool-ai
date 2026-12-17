'use strict';

const crypto = require('node:crypto');
const sharp = require('sharp');

const DEFAULT_DHASH_THRESHOLD = 6; // <= 6/64 bits (~90.6% visual similarity)
const DEFAULT_JACCARD_THRESHOLD = 0.85;
const DEFAULT_COSINE_THRESHOLD = 0.88;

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

function computeContentHash(rawText) {
  const normalized = normalizeText(rawText);
  if (!normalized) return '';
  return computeSha256(normalized);
}

/**
 * Tách từ unigram + bigram từ chuỗi đã chuẩn hóa để tăng độ nhạy phát hiện spam/báo cáo lặp.
 */
function tokenizeText(rawText) {
  const normalized = normalizeText(rawText);
  if (!normalized) return [];
  const words = normalized.split(' ').filter(Boolean);
  const tokens = [...words];
  for (let i = 0; i < words.length - 1; i += 1) {
    tokens.push(`${words[i]}_${words[i + 1]}`);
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
 * Tính Perceptual Difference Hash (dHash 64-bit) cho ảnh bằng Sharp (9x8 grayscale).
 */
async function computeImageDHash(imageBuffer) {
  if (!imageBuffer || imageBuffer.length === 0) return null;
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

function hammingDistanceHex(hexA, hexB) {
  if (!hexA || !hexB || hexA.length !== 16 || hexB.length !== 16) {
    return Infinity;
  }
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

/**
 * Kiểm tra trùng lặp ảnh (SHA-256 + dHash) trong danh sách báo cáo gần đây.
 */
function findDuplicateImage({ imageHash, imagePerceptualHash, recentReports }) {
  if (!Array.isArray(recentReports) || recentReports.length === 0) {
    return null;
  }

  if (imageHash) {
    const exact = recentReports.find((r) => r.imageHash && r.imageHash === imageHash);
    if (exact) {
      return {
        reason: 'IMAGE_EXACT',
        similarity: 1,
        matchedReport: exact,
      };
    }
  }

  if (imagePerceptualHash) {
    let bestMatch = null;
    let bestDist = Infinity;
    for (const report of recentReports) {
      if (!report.imagePerceptualHash) continue;
      const dist = hammingDistanceHex(imagePerceptualHash, report.imagePerceptualHash);
      if (dist <= DEFAULT_DHASH_THRESHOLD && dist < bestDist) {
        bestDist = dist;
        bestMatch = report;
      }
    }
    if (bestMatch) {
      return {
        reason: 'IMAGE_SIMILAR',
        distance: bestDist,
        similarity: Number(((64 - bestDist) / 64).toFixed(3)),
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
}) {
  if (!Array.isArray(recentReports) || recentReports.length === 0) {
    return null;
  }

  const normalized = normalizeText(combinedText);
  if (normalized.length < 10) return null;

  const targetHash = contentHash || computeSha256(normalized);
  const targetTokens =
    Array.isArray(contentTokens) && contentTokens.length > 0
      ? contentTokens
      : tokenizeText(normalized);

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
        matchedReport: report,
      };
    }
  }

  if (normalized.length < 15 || targetTokens.length === 0) return null;

  let bestMatch = null;
  let bestScore = 0;

  for (const report of recentReports) {
    if (
      hasStudentNoteConstraint &&
      normalizeText(report.studentNote || '') !== targetNoteNorm
    ) {
      continue;
    }
    const candidateTokens =
      Array.isArray(report.contentTokens) && report.contentTokens.length > 0
        ? report.contentTokens
        : tokenizeText(
            [report.textContent, report.studentNote, report.ocrText]
              .filter(Boolean)
              .join('\n')
              .trim()
          );
    if (candidateTokens.length === 0) continue;

    const jaccard = jaccardSimilarity(targetTokens, candidateTokens);
    const cosine = cosineSimilarity(targetTokens, candidateTokens);
    const score = Math.max(jaccard, cosine);

    if (
      (jaccard >= DEFAULT_JACCARD_THRESHOLD || cosine >= DEFAULT_COSINE_THRESHOLD) &&
      score > bestScore
    ) {
      bestScore = score;
      bestMatch = report;
    }
  }

  if (bestMatch) {
    return {
      reason: 'TEXT_SIMILAR',
      similarity: Number(bestScore.toFixed(3)),
      matchedReport: bestMatch,
    };
  }

  return null;
}

module.exports = {
  DEFAULT_DHASH_THRESHOLD,
  DEFAULT_JACCARD_THRESHOLD,
  DEFAULT_COSINE_THRESHOLD,
  computeSha256,
  normalizeText,
  computeContentHash,
  tokenizeText,
  jaccardSimilarity,
  cosineSimilarity,
  computeImageDHash,
  hammingDistanceHex,
  findDuplicateImage,
  findDuplicateContent,
};
