'use strict';

const crypto = require('node:crypto');
const sharp = require('sharp');
const nativeLoader = require('../../native_core');

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const MAX_STRIP_BYTES = 12 * 1024 * 1024;
const MAX_IMAGE_DIM = 4096;
const MAX_IMAGE_PIXELS = 16_777_216;
const CROCKFORD_SAFE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

const MSG_INVALID_MAGIC =
  'File ảnh không hợp lệ hoặc bị đổi đuôi giả mạo. Chỉ chấp nhận ảnh chụp màn hình PNG, JPG hoặc WebP thật.';
const MSG_BOMB_REJECTED =
  'Kích thước ảnh vượt quá giới hạn an toàn (tối đa 4096×4096 pixel).';
const MSG_CORRUPTED =
  'Tệp ảnh bị hỏng hoặc không thể giải mã. Vui lòng chụp lại ảnh màn hình rõ nét hơn.';
const MSG_TOO_SMALL =
  'Kích thước ảnh quá nhỏ (tối thiểu 24×24 pixel). Vui lòng gửi ảnh chụp màn hình đầy đủ hơn.';
const MSG_BLANK_OR_DARK =
  'Ảnh bị tối đen, trắng xóa hoặc không đủ độ tương phản. Vui lòng chụp rõ màn hình hơn để hệ thống hỗ trợ chính xác.';
const MSG_TOO_BLURRY =
  'Ảnh bị mờ/lỗi, vui lòng chụp rõ màn hình hơn để hệ thống hỗ trợ chính xác.';
const MSG_NOISE_GARBAGE =
  'Ảnh chỉ chứa nhiễu hạt ngẫu nhiên, không có nội dung rõ ràng. Vui lòng chụp lại ảnh màn hình thật.';

const AI_META_MARKERS = [
  ['stable diffusion', 'Phát hiện siêu dữ liệu AI: Stable Diffusion'],
  ['midjourney', 'Phát hiện siêu dữ liệu AI: Midjourney'],
  ['dall-e', 'Phát hiện siêu dữ liệu AI: DALL-E'],
  ['comfyui', 'Phát hiện siêu dữ liệu AI: ComfyUI'],
  ['automatic1111', 'Phát hiện siêu dữ liệu AI: Automatic1111'],
  ['invokeai', 'Phát hiện siêu dữ liệu AI: InvokeAI'],
  ['novelai', 'Phát hiện siêu dữ liệu AI: NovelAI'],
  ['adobe firefly', 'Phát hiện siêu dữ liệu AI: Adobe Firefly'],
  ['photoshop', 'Phát hiện dấu vết phần mềm chỉnh sửa: Photoshop'],
  ['gimp', 'Phát hiện dấu vết phần mềm chỉnh sửa: GIMP'],
  ['lightroom', 'Phát hiện dấu vết phần mềm chỉnh sửa: Lightroom'],
  ['canva', 'Phát hiện dấu vết công cụ thiết kế/chỉnh sửa: Canva'],
  ['picsart', 'Phát hiện dấu vết phần mềm chỉnh sửa: PicsArt'],
  ['snapseed', 'Phát hiện dấu vết phần mềm chỉnh sửa: Snapseed'],
  ['remini', 'Phát hiện dấu vết công cụ AI làm nét: Remini'],
  ['ai generated', 'Phát hiện nhãn AI Generated trong siêu dữ liệu'],
  ['c2pa', 'Phát hiện chữ ký/siêu dữ liệu nguồn gốc C2PA'],
  ['dreamstudio', 'Phát hiện siêu dữ liệu AI: DreamStudio'],
  ['flux', 'Phát hiện siêu dữ liệu AI: Flux'],
  ['imagen', 'Phát hiện siêu dữ liệu AI: Imagen'],
];

const AI_TRAILING_MARKERS = AI_META_MARKERS.filter(([needle]) => needle.length >= 6).concat([
  ['parameters', "Phát hiện chunk 'parameters' đặc trưng của ảnh sinh AI"],
]);

let activeWorkers = 0;
const waitQueue = [];

function resolveConcurrencyLimit() {
  const parsed = Number.parseInt(String(process.env.NATIVE_CONCURRENCY_LIMIT || '2'), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 2;
  return Math.min(32, parsed);
}

function acquireSlot() {
  const limit = resolveConcurrencyLimit();
  if (activeWorkers < limit) {
    activeWorkers += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    waitQueue.push(resolve);
  });
}

function releaseSlot() {
  const limit = resolveConcurrencyLimit();
  if (waitQueue.length > 0 && activeWorkers <= limit) {
    const next = waitQueue.shift();
    if (next) {
      next();
      return;
    }
  }
  activeWorkers = Math.max(0, activeWorkers - 1);
  while (waitQueue.length > 0 && activeWorkers < limit) {
    activeWorkers += 1;
    const next = waitQueue.shift();
    if (next) next();
  }
}

/**
 * Bound native/Sharp image processing concurrency to prevent Render 512MB RAM OOM
 * and keep the Node.js Event Loop responsive under load.
 */
async function runWithNativeConcurrency(fn) {
  if (typeof fn !== 'function') {
    throw new TypeError('runWithNativeConcurrency requires a function.');
  }
  await acquireSlot();
  try {
    return await fn();
  } finally {
    releaseSlot();
  }
}

function isNativeLoaded() {
  return nativeLoader.isNativeLoaded();
}

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input);
  return null;
}

function detectMagicFormat(buf) {
  if (!buf || buf.length < 3) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

function rejectResult(sha256, byteLength, format, width, height, rejectCode, rejectMessage) {
  return {
    valid: false,
    rejectCode,
    rejectMessage,
    format,
    width,
    height,
    byteLength,
    laplacianVariance: 0,
    edgeStrengthP95: 0,
    meanLuminance: 0,
    stdLuminance: 0,
    dynamicRange: 0,
    entropy: 0,
    qualityPassed: false,
    qualityCode: rejectCode,
    qualityMessage: rejectMessage,
    authenticityScore: 0,
    suspectedAiOrEdited: false,
    forensicsReasons: [],
    elaScore: 0,
    noiseInconsistency: 0,
    sha256,
    dhash: null,
    phash: null,
    engine: 'js-sharp-fallback',
  };
}

function scanAsciiSlice(slice, markers, reasons) {
  if (!slice || slice.length === 0) return false;
  const capped = slice.subarray(0, Math.min(slice.length, 262_144));
  let cleaned = '';
  for (let i = 0; i < capped.length; i += 1) {
    const b = capped[i];
    if (b === 0) continue;
    if ((b >= 0x21 && b <= 0x7e) || b === 0x20 || b === 0x0a || b === 0x09) {
      cleaned += String.fromCharCode(b).toLowerCase();
    } else {
      cleaned += ' ';
    }
  }
  let hit = false;
  for (const [needle, label] of markers) {
    if (cleaned.includes(needle)) {
      hit = true;
      if (!reasons.includes(label)) reasons.push(label);
    }
  }
  return hit;
}

function scanContainerMetadataFallback(buf, fmt, reasons) {
  let hit = false;
  if (fmt === 'png') {
    let pos = 8;
    while (pos + 12 <= buf.length) {
      const len = buf.readUInt32BE(pos);
      const ctype = buf.subarray(pos + 4, pos + 8).toString('ascii');
      const dataStart = pos + 8;
      const dataEnd = dataStart + len;
      if (dataEnd + 4 > buf.length) break;
      if (['tEXt', 'iTXt', 'zTXt', 'eXIf', 'caBX'].includes(ctype)) {
        const chunk = buf.subarray(dataStart, dataEnd);
        if (['tEXt', 'iTXt', 'zTXt'].includes(ctype)) {
          const nul = chunk.indexOf(0);
          const kw = chunk
            .subarray(0, nul >= 0 ? nul : Math.min(chunk.length, 32))
            .toString('utf8')
            .trim()
            .toLowerCase();
          if (kw === 'parameters' || kw === 'prompt' || kw === 'workflow') {
            hit = true;
            const msg = `Phát hiện PNG metadata chunk '${kw}' đặc trưng ảnh AI`;
            if (!reasons.includes(msg)) reasons.push(msg);
          }
        }
        if (scanAsciiSlice(chunk, AI_META_MARKERS, reasons)) hit = true;
      }
      pos = dataEnd + 4;
      if (ctype === 'IEND') break;
    }
    if (pos < buf.length && scanAsciiSlice(buf.subarray(pos), AI_TRAILING_MARKERS, reasons)) {
      hit = true;
    }
  } else if (fmt === 'jpeg') {
    let pos = 2;
    while (pos + 4 <= buf.length) {
      if (buf[pos] !== 0xff) break;
      const marker = buf[pos + 1];
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd8)) {
        pos += 2;
        continue;
      }
      const segLen = buf.readUInt16BE(pos + 2);
      if (segLen < 2 || pos + 2 + segLen > buf.length) break;
      if ((marker >= 0xe1 && marker <= 0xef) || marker === 0xfe) {
        if (scanAsciiSlice(buf.subarray(pos + 4, pos + 2 + segLen), AI_META_MARKERS, reasons)) {
          hit = true;
        }
      }
      pos += 2 + segLen;
    }
    const eoi = buf.lastIndexOf(Buffer.from([0xff, 0xd9]));
    if (eoi >= 0 && eoi + 2 < buf.length) {
      if (scanAsciiSlice(buf.subarray(eoi + 2), AI_TRAILING_MARKERS, reasons)) hit = true;
    }
  } else if (fmt === 'webp') {
    let pos = 12;
    while (pos + 8 <= buf.length) {
      const fourcc = buf.subarray(pos, pos + 4).toString('ascii');
      const chunkLen = buf.readUInt32LE(pos + 4);
      const dataStart = pos + 8;
      const dataEnd = Math.min(buf.length, dataStart + chunkLen);
      if (['EXIF', 'XMP ', 'ICCP', 'C2PA'].includes(fourcc)) {
        if (scanAsciiSlice(buf.subarray(dataStart, dataEnd), AI_META_MARKERS, reasons)) {
          hit = true;
        }
      }
      pos = dataStart + chunkLen + (chunkLen % 2);
    }
    if (pos < buf.length && scanAsciiSlice(buf.subarray(pos), AI_TRAILING_MARKERS, reasons)) {
      hit = true;
    }
  }
  return hit;
}

function isAiDimension(w, h) {
  const key = `${w}x${h}`;
  return new Set([
    '512x512',
    '768x768',
    '1024x1024',
    '1536x1536',
    '2048x2048',
    '512x768',
    '768x512',
    '896x1152',
    '1152x896',
    '832x1216',
    '1216x832',
    '1024x1792',
    '1792x1024',
  ]).has(key);
}

async function computeDHashFallback(baseRgbBuf, width, height) {
  const { data } = await sharp(baseRgbBuf, { raw: { width, height, channels: 3 } })
    .grayscale()
    .resize(9, 8, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true });

  let bits = 0n;
  for (let row = 0; row < 8; row += 1) {
    const off = row * 9;
    for (let col = 0; col < 8; col += 1) {
      bits = (bits << 1n) | (data[off + col] < data[off + col + 1] ? 1n : 0n);
    }
  }
  return bits.toString(16).padStart(16, '0');
}

async function computePHashFallback(baseRgbBuf, width, height) {
  const N = 32;
  const { data } = await sharp(baseRgbBuf, { raw: { width, height, channels: 3 } })
    .grayscale()
    .resize(N, N, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true });

  const piOver2N = Math.PI / (2 * N);
  const cosTbl = Array.from({ length: 8 }, (_, u) =>
    Array.from({ length: N }, (_, x) => Math.cos((2 * x + 1) * u * piOver2N))
  );

  const rowDct = Array.from({ length: 8 }, () => new Float64Array(N));
  for (let y = 0; y < N; y += 1) {
    const rowOff = y * N;
    for (let u = 0; u < 8; u += 1) {
      let sum = 0;
      for (let x = 0; x < N; x += 1) {
        sum += data[rowOff + x] * cosTbl[u][x];
      }
      rowDct[u][y] = sum;
    }
  }

  const dct = new Float64Array(64);
  const ac = [];
  for (let u = 0; u < 8; u += 1) {
    const au = u === 0 ? Math.sqrt(1 / N) : Math.sqrt(2 / N);
    for (let v = 0; v < 8; v += 1) {
      const av = v === 0 ? Math.sqrt(1 / N) : Math.sqrt(2 / N);
      let sum = 0;
      for (let y = 0; y < N; y += 1) {
        sum += rowDct[u][y] * cosTbl[v][y];
      }
      const val = au * av * sum;
      dct[u * 8 + v] = val;
      if (!(u === 0 && v === 0)) ac.push(val);
    }
  }
  ac.sort((a, b) => a - b);
  const median = ac[31];

  let bits = 0n;
  for (let i = 0; i < 64; i += 1) {
    bits = (bits << 1n) | (dct[i] > median ? 1n : 0n);
  }
  return bits.toString(16).padStart(16, '0');
}

async function inspectAndHashImageFallback(buf, maxBytes) {
  const sha256 = crypto.createHash('sha256').update(buf || Buffer.alloc(0)).digest('hex');
  const byteLength = buf ? buf.length : 0;
  if (!buf || byteLength === 0) {
    return rejectResult(sha256, 0, null, 0, 0, 'INVALID_IMAGE_MAGIC', MSG_INVALID_MAGIC);
  }
  if (byteLength > maxBytes) {
    const limitMb = Math.max(1, Math.round(maxBytes / (1024 * 1024)));
    return rejectResult(
      sha256,
      byteLength,
      null,
      0,
      0,
      'IMAGE_TOO_LARGE',
      `Kích thước ảnh vượt quá giới hạn ${limitMb}MB.`
    );
  }

  const fmt = detectMagicFormat(buf);
  if (!fmt) {
    return rejectResult(sha256, byteLength, null, 0, 0, 'INVALID_IMAGE_MAGIC', MSG_INVALID_MAGIC);
  }

  if (fmt === 'png' && buf.length >= 24 && buf.subarray(12, 16).toString('ascii') === 'IHDR') {
    const ihdrW = buf.readUInt32BE(16);
    const ihdrH = buf.readUInt32BE(20);
    if (ihdrW > MAX_IMAGE_DIM || ihdrH > MAX_IMAGE_DIM || ihdrW * ihdrH > MAX_IMAGE_PIXELS) {
      return rejectResult(sha256, byteLength, fmt, ihdrW, ihdrH, 'IMAGE_BOMB_REJECTED', MSG_BOMB_REJECTED);
    }
  }

  let meta;
  try {
    meta = await sharp(buf, { failOn: 'error', limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
  } catch (err) {
    if (String(err?.message || '').toLowerCase().includes('pixel limit')) {
      return rejectResult(sha256, byteLength, fmt, 0, 0, 'IMAGE_BOMB_REJECTED', MSG_BOMB_REJECTED);
    }
    return rejectResult(sha256, byteLength, fmt, 0, 0, 'CORRUPTED_IMAGE', MSG_CORRUPTED);
  }

  const rawW = Number(meta.width || 0);
  const rawH = Number(meta.height || 0);
  if (rawW === 0 || rawH === 0) {
    return rejectResult(sha256, byteLength, fmt, rawW, rawH, 'CORRUPTED_IMAGE', MSG_CORRUPTED);
  }
  if (rawW > MAX_IMAGE_DIM || rawH > MAX_IMAGE_DIM || rawW * rawH > MAX_IMAGE_PIXELS) {
    return rejectResult(sha256, byteLength, fmt, rawW, rawH, 'IMAGE_BOMB_REJECTED', MSG_BOMB_REJECTED);
  }

  let decoded;
  try {
    decoded = await sharp(buf, { failOn: 'error', limitInputPixels: MAX_IMAGE_PIXELS })
      .rotate()
      .flatten({ background: '#ffffff' })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
  } catch {
    return rejectResult(sha256, byteLength, fmt, rawW, rawH, 'CORRUPTED_IMAGE', MSG_CORRUPTED);
  }

  const width = decoded.info.width;
  const height = decoded.info.height;
  const rgbBuf = decoded.data;

  const [dhash, phash] = await Promise.all([
    computeDHashFallback(rgbBuf, width, height),
    computePHashFallback(rgbBuf, width, height),
  ]);

  const forensicsReasons = [];
  const metadataHit = scanContainerMetadataFallback(buf, fmt, forensicsReasons);

  if (width < 24 || height < 24) {
    const authenticityScore = metadataHit ? 45 : 95;
    return {
      valid: true,
      rejectCode: null,
      rejectMessage: null,
      format: fmt,
      width,
      height,
      byteLength,
      laplacianVariance: 0,
      edgeStrengthP95: 0,
      meanLuminance: 0,
      stdLuminance: 0,
      dynamicRange: 0,
      entropy: 0,
      qualityPassed: false,
      qualityCode: 'IMAGE_TOO_SMALL',
      qualityMessage: MSG_TOO_SMALL,
      authenticityScore,
      suspectedAiOrEdited: authenticityScore < 65 || metadataHit,
      forensicsReasons,
      elaScore: 0,
      noiseInconsistency: 0,
      sha256,
      dhash,
      phash,
      engine: 'js-sharp-fallback',
    };
  }

  const scaledW = width > 640 ? 640 : width;
  const scaledH = width > 640 ? Math.max(1, Math.round((height * 640) / width)) : height;
  const { data: qLuma, info: qInfo } = await sharp(rgbBuf, {
    raw: { width, height, channels: 3 },
  })
    .resize(scaledW, scaledH)
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const qw = qInfo.width;
  const qh = qInfo.height;
  const n = qLuma.length || 1;
  const hist = new Uint32Array(256);
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    sum += qLuma[i];
    hist[qLuma[i]] += 1;
  }
  const meanLuminance = sum / n;
  let varSum = 0;
  for (let i = 0; i < n; i += 1) {
    const d = qLuma[i] - meanLuminance;
    varSum += d * d;
  }
  const stdLuminance = Math.sqrt(varSum / n);
  const pTarget = Math.ceil(n * 0.02);
  let p02 = 0;
  let cum = 0;
  for (let v = 0; v < 256; v += 1) {
    cum += hist[v];
    if (cum >= pTarget) {
      p02 = v;
      break;
    }
  }
  let p98 = 255;
  cum = 0;
  for (let v = 255; v >= 0; v -= 1) {
    cum += hist[v];
    if (cum >= pTarget) {
      p98 = v;
      break;
    }
  }
  const dynamicRange = Math.max(0, p98 - p02);
  let entropy = 0;
  for (let v = 0; v < 256; v += 1) {
    if (hist[v] > 0) {
      const p = hist[v] / n;
      entropy -= p * Math.log2(p);
    }
  }

  let laplacianVariance = 0;
  let edgeStrengthP95 = 0;
  if (qw >= 3 && qh >= 3) {
    const count = (qw - 2) * (qh - 2);
    let lapSum = 0;
    let lapSqSum = 0;
    const edges = new Float64Array(count);
    let ei = 0;
    for (let y = 1; y < qh - 1; y += 1) {
      const row = y * qw;
      for (let x = 1; x < qw - 1; x += 1) {
        const idx = row + x;
        const c = qLuma[idx];
        const lap = qLuma[idx - qw] + qLuma[idx + qw] + qLuma[idx - 1] + qLuma[idx + 1] - 4 * c;
        lapSum += lap;
        lapSqSum += lap * lap;
        const gx = (qLuma[idx + 1] - qLuma[idx - 1]) * 0.5;
        const gy = (qLuma[idx + qw] - qLuma[idx - qw]) * 0.5;
        edges[ei] = Math.sqrt(gx * gx + gy * gy);
        ei += 1;
      }
    }
    const lapMean = lapSum / count;
    laplacianVariance = Math.max(0, lapSqSum / count - lapMean * lapMean);
    edges.sort();
    edgeStrengthP95 = edges[Math.min(count - 1, Math.floor(count * 0.95))] || 0;
  }

  let qualityPassed = true;
  let qualityCode = null;
  let qualityMessage = null;
  if (
    (meanLuminance < 12 && stdLuminance < 15) ||
    (meanLuminance > 246 && stdLuminance < 15) ||
    dynamicRange < 16 ||
    (stdLuminance < 4.5 && laplacianVariance < 12)
  ) {
    qualityPassed = false;
    qualityCode = 'IMAGE_BLANK_OR_DARK';
    qualityMessage = MSG_BLANK_OR_DARK;
  } else if (
    laplacianVariance < 14 ||
    (laplacianVariance < 28 && edgeStrengthP95 < 20)
  ) {
    qualityPassed = false;
    qualityCode = 'IMAGE_TOO_BLURRY';
    qualityMessage = MSG_TOO_BLURRY;
  } else if (
    (entropy > 7.75 && laplacianVariance > 7500 && stdLuminance > 65) ||
    (entropy > 7.5 && laplacianVariance > 25000 && stdLuminance > 45)
  ) {
    qualityPassed = false;
    qualityCode = 'IMAGE_NOISE_GARBAGE';
    qualityMessage = MSG_NOISE_GARBAGE;
  }

  // Local ELA approximation
  let elaScore = 0;
  try {
    const elaW = width > 1024 ? 1024 : width;
    const elaH = width > 1024 ? Math.max(24, Math.round((height * 1024) / width)) : height;
    const srcEla =
      width > 1024
        ? await sharp(rgbBuf, { raw: { width, height, channels: 3 } })
            .resize(elaW, elaH)
            .raw()
            .toBuffer()
        : rgbBuf;
    const jpegQ90 = await sharp(srcEla, { raw: { width: elaW, height: elaH, channels: 3 } })
      .jpeg({ quality: 90 })
      .toBuffer();
    const reEla = await sharp(jpegQ90).removeAlpha().raw().toBuffer();
    const bxCount = Math.floor(elaW / 8);
    const byCount = Math.floor(elaH / 8);
    if (bxCount >= 2 && byCount >= 2 && reEla.length === srcEla.length) {
      const stride = elaW * 3;
      const diffs = [];
      for (let by = 0; by < byCount; by += 1) {
        for (let bx = 0; bx < bxCount; bx += 1) {
          let s = 0;
          for (let dy = 0; dy < 8; dy += 1) {
            const off = (by * 8 + dy) * stride + bx * 24;
            for (let c = 0; c < 24; c += 1) {
              s += Math.abs(srcEla[off + c] - reEla[off + c]);
            }
          }
          diffs.push(s / (64 * 3));
        }
      }
      diffs.sort((a, b) => a - b);
      const med = diffs[Math.floor(diffs.length / 2)];
      const p98Val = diffs[Math.min(diffs.length - 1, Math.floor(diffs.length * 0.98))];
      const maxVal = diffs[diffs.length - 1];
      const ratio = Math.max(0, p98Val - med) / (med + 3.0);
      const peakRatio = Math.max(0, maxVal - med) / (med + 4.0);
      elaScore = Math.min(100, Math.max(0, ratio * 18 + peakRatio * 7));
    }
  } catch {
    elaScore = 0;
  }

  // 4x4 grid high-frequency noise consistency
  let noiseInconsistency = 0;
  if (qw >= 32 && qh >= 32) {
    const cw = Math.floor(qw / 4);
    const ch = Math.floor(qh / 4);
    const energies = [];
    for (let gy = 0; gy < 4; gy += 1) {
      for (let gx = 0; gx < 4; gx += 1) {
        const x0 = Math.max(1, gx * cw);
        const x1 = Math.max(x0, Math.min(qw - 1, (gx + 1) * cw));
        const y0 = Math.max(1, gy * ch);
        const y1 = Math.max(y0, Math.min(qh - 1, (gy + 1) * ch));
        let hfSum = 0;
        let cnt = 0;
        for (let y = y0; y < y1; y += 1) {
          const row = y * qw;
          for (let x = x0; x < x1; x += 1) {
            const idx = row + x;
            const avg4 =
              (qLuma[idx - qw] + qLuma[idx + qw] + qLuma[idx - 1] + qLuma[idx + 1]) * 0.25;
            hfSum += Math.abs(qLuma[idx] - avg4);
            cnt += 1;
          }
        }
        if (cnt > 0) {
          const m = hfSum / cnt;
          if (m > 0.4) energies.push(m);
        }
      }
    }
    if (energies.length >= 3) {
      const m = energies.reduce((a, b) => a + b, 0) / energies.length;
      if (m > 0.001) {
        const v = energies.reduce((a, b) => a + (b - m) ** 2, 0) / energies.length;
        noiseInconsistency = Math.min(100, Math.max(0, (Math.sqrt(v) / m) * 40));
      }
    }
  }

  let score = 100;
  if (metadataHit) score -= 48;
  if (isAiDimension(width, height)) {
    score -= 15;
    forensicsReasons.push(`Kích thước ${width}×${height} trùng khớp chuẩn ảnh sinh AI`);
  }
  if (elaScore > 70) {
    score -= 22;
    forensicsReasons.push(`Phát hiện chênh lệch nén ELA cục bộ cao (${elaScore.toFixed(1)})`);
  } else if (elaScore > 50) {
    score -= 12;
    forensicsReasons.push(`Có dấu hiệu bất thường mức lỗi nén ELA (${elaScore.toFixed(1)})`);
  }
  if (noiseInconsistency > 72) {
    score -= 12;
    forensicsReasons.push(
      `Nhiễu tần số cao phân bố không đồng nhất giữa các vùng (${noiseInconsistency.toFixed(1)})`
    );
  }
  if (metadataHit && score >= 65) score = 52;
  const authenticityScore = Math.max(0, Math.min(100, score));
  const suspectedAiOrEdited = authenticityScore < 65 || metadataHit;

  return {
    valid: true,
    rejectCode: null,
    rejectMessage: null,
    format: fmt,
    width,
    height,
    byteLength,
    laplacianVariance: Number(laplacianVariance.toFixed(2)),
    edgeStrengthP95: Number(edgeStrengthP95.toFixed(2)),
    meanLuminance: Number(meanLuminance.toFixed(2)),
    stdLuminance: Number(stdLuminance.toFixed(2)),
    dynamicRange: Number(dynamicRange.toFixed(2)),
    entropy: Number(entropy.toFixed(3)),
    qualityPassed,
    qualityCode,
    qualityMessage,
    authenticityScore,
    suspectedAiOrEdited,
    forensicsReasons,
    elaScore: Number(elaScore.toFixed(2)),
    noiseInconsistency: Number(noiseInconsistency.toFixed(2)),
    sha256,
    dhash,
    phash,
    engine: 'js-sharp-fallback',
  };
}

async function preprocessImageForOcrFallback(imageBuffer) {
  const base = sharp(imageBuffer, { failOn: 'none', limitInputPixels: MAX_IMAGE_PIXELS }).rotate();
  const [meta, rawStats] = await Promise.all([base.metadata(), base.stats()]);
  let avgLuminance = 255;
  if (rawStats.isOpaque === false) {
    const flatGray = await sharp(imageBuffer, { failOn: 'none', limitInputPixels: MAX_IMAGE_PIXELS })
      .rotate()
      .flatten({ background: '#ffffff' })
      .grayscale()
      .raw()
      .toBuffer();
    if (flatGray.length > 0) {
      let sum = 0;
      for (let i = 0; i < flatGray.length; i += 1) sum += flatGray[i];
      avgLuminance = sum / flatGray.length;
    }
  } else {
    const channels = rawStats.channels || [];
    const rgbMeans = channels.slice(0, 3).map((c) => Number(c?.mean ?? 255));
    if (rgbMeans.length > 0) {
      avgLuminance = rgbMeans.reduce((sum, val) => sum + val, 0) / rgbMeans.length;
    }
  }
  const darkModeInverted =
    avgLuminance < 128 || (rawStats.dominant?.r < 48 && avgLuminance < 148);

  const origWidth = Number(meta.width || 0);
  const origHeight = Number(meta.height || 0);
  const maxOrig = Math.max(origWidth, origHeight, 1);
  let targetWidth = origWidth;
  if (origWidth > 0 && origWidth < 1200) {
    const desiredScale = origWidth < 920 ? 2.4 : 2.1;
    const scale = Math.min(desiredScale, 2600 / maxOrig);
    targetWidth = Math.max(1, Math.round(origWidth * scale));
  } else if (maxOrig > 2600 && origWidth > 0) {
    targetWidth = Math.max(1, Math.round((origWidth * 2600) / maxOrig));
  }

  let pipeline = sharp(imageBuffer, { failOn: 'none', limitInputPixels: MAX_IMAGE_PIXELS })
    .rotate()
    .flatten({
      background: darkModeInverted ? '#0f172a' : '#ffffff',
    });

  if (targetWidth > 0 && targetWidth !== origWidth) {
    pipeline = pipeline.resize({
      width: targetWidth,
      kernel: sharp.kernel.lanczos3,
      withoutEnlargement: false,
    });
  }

  const { data: rgbBuf, info } = await pipeline.removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const gw = info.width;
  const gh = info.height;
  const n = gw * gh;
  const gray = Buffer.alloc(n);
  if (darkModeInverted) {
    for (let i = 0; i < n; i += 1) {
      const r = rgbBuf[i * 3];
      const g = rgbBuf[i * 3 + 1];
      const b = rgbBuf[i * 3 + 2];
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      const whiteScore = 0.3 * luma + 0.7 * Math.min(r, g, b);
      gray[i] = Math.max(0, Math.min(255, Math.round(255 - whiteScore)));
    }
    // P00.05..P99.5 contrast stretch first so canvas (#18191a) snaps to 255 without clipping sparse text
    const histStretch = new Uint32Array(256);
    for (let i = 0; i < n; i += 1) histStretch[gray[i]] += 1;
    const lowCut = Math.max(1, Math.min(250, Math.round(n * 0.0005)));
    const highCut = Math.max(1, Math.ceil(n * 0.005));
    let minV = 0;
    let maxV = 255;
    for (let v = 0, c = 0; v < 256; v += 1) {
      c += histStretch[v];
      if (c >= lowCut) {
        minV = v;
        break;
      }
    }
    for (let v = 255, c = 0; v >= 0; v -= 1) {
      c += histStretch[v];
      if (c >= highCut) {
        maxV = v;
        break;
      }
    }
    const span = maxV - minV;
    if (span > 10) {
      for (let i = 0; i < n; i += 1) {
        gray[i] = Math.max(0, Math.min(255, Math.round(((gray[i] - minV) * 255) / span)));
      }
    }

    const histMid = new Uint32Array(256);
    let midCount = 0;
    for (let i = 0; i < n; i += 1) {
      const val = gray[i];
      if (val >= 158 && val <= 248) {
        histMid[val] += 1;
        midCount += 1;
      }
    }
    if (midCount >= Math.ceil(n * 0.025)) {
      const targetP25 = Math.ceil(midCount * 0.25);
      let acc = 0;
      let p25 = 248;
      for (let v = 158; v <= 248; v += 1) {
        acc += histMid[v];
        if (acc >= targetP25) {
          p25 = v;
          break;
        }
      }
      const bgCut = Math.max(150, Math.min(238, p25 - 14));
      for (let i = 0; i < n; i += 1) {
        const val = gray[i];
        gray[i] =
          val >= bgCut
            ? 255
            : Math.max(0, Math.min(255, Math.round(Math.pow(val / bgCut, 1.22) * 244)));
      }
    }
  } else {
    for (let i = 0; i < n; i += 1) {
      gray[i] = Math.max(
        0,
        Math.min(
          255,
          Math.round(0.299 * rgbBuf[i * 3] + 0.587 * rgbBuf[i * 3 + 1] + 0.114 * rgbBuf[i * 3 + 2])
        )
      );
    }
    const histLight = new Uint32Array(256);
    for (let i = 0; i < n; i += 1) histLight[gray[i]] += 1;
    const lowCutP1 = Math.max(1, Math.ceil(n * 0.01));
    const lowCutSparse = Math.max(1, Math.min(250, Math.round(n * 0.0005)));
    const highCut = Math.max(1, Math.ceil(n * 0.01));
    let minV = 0;
    let maxV = 255;
    for (let v = 0, c = 0; v < 256; v += 1) {
      c += histLight[v];
      if (c >= lowCutP1) {
        minV = v;
        break;
      }
    }
    if (minV > 75) {
      for (let v = 0, c = 0; v < 256; v += 1) {
        c += histLight[v];
        if (c >= lowCutSparse) {
          minV = v;
          break;
        }
      }
    }
    for (let v = 255, c = 0; v >= 0; v -= 1) {
      c += histLight[v];
      if (c >= highCut) {
        maxV = v;
        break;
      }
    }
    const span = maxV - minV;
    if (span > 10) {
      for (let i = 0; i < n; i += 1) {
        gray[i] = Math.max(0, Math.min(255, Math.round(((gray[i] - minV) * 255) / span)));
      }
    }
  }

  const processedBuffer = await sharp(gray, { raw: { width: gw, height: gh, channels: 1 } })
    .extend({ top: 16, bottom: 16, left: 16, right: 16, background: '#ffffff' })
    .png({ compressionLevel: 6 })
    .toBuffer();

  return {
    buffer: processedBuffer,
    darkModeInverted,
    originalWidth: origWidth,
    processedWidth: gw || origWidth,
    engine: 'js-sharp-fallback',
  };
}

function hammingDistanceHexFallback(hexA, hexB) {
  const a = String(hexA || '').trim();
  const b = String(hexB || '').trim();
  if (a.length !== 16 || b.length !== 16) return Infinity;
  if (!/^[0-9a-fA-F]{16}$/.test(a) || !/^[0-9a-fA-F]{16}$/.test(b)) return Infinity;
  let diff = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let dist = 0;
  while (diff > 0n) {
    diff &= diff - 1n;
    dist += 1;
  }
  return dist;
}

function fnv1a64MixedBigInt(str) {
  const buf = Buffer.from(str, 'utf8');
  let hash = 0xcbf29ce484222325n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < buf.length; i += 1) {
    hash ^= BigInt(buf[i]);
    hash = (hash * 0x100000001b3n) & mask;
  }
  hash ^= hash >> 30n;
  hash = (hash * 0xbf58476d1ce4e5b9n) & mask;
  hash ^= hash >> 27n;
  hash = (hash * 0x94d049bb133111ebn) & mask;
  hash ^= hash >> 31n;
  return hash;
}

function computeSimhash64Fallback(text) {
  const normalized = String(text || '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return '0000000000000000';
  const words = normalized.split(' ').filter(Boolean);
  if (words.length === 0) return '0000000000000000';

  const weights = new Int32Array(64);
  const addFeature = (feature, w) => {
    const h = fnv1a64MixedBigInt(feature);
    for (let bit = 0; bit < 64; bit += 1) {
      if ((h >> BigInt(bit)) & 1n) weights[bit] += w;
      else weights[bit] -= w;
    }
  };

  for (const w of words) addFeature(w, 2);
  for (let i = 0; i < words.length - 1; i += 1) {
    addFeature(`${words[i]}_${words[i + 1]}`, 3);
  }
  if (words.length <= 2) {
    const chars = Array.from(words.join(' '));
    for (let i = 0; i <= chars.length - 3; i += 1) {
      addFeature(chars.slice(i, i + 3).join(''), 1);
    }
  }

  let res = 0n;
  for (let bit = 0; bit < 64; bit += 1) {
    if (weights[bit] > 0) res |= 1n << BigInt(bit);
  }
  return res.toString(16).padStart(16, '0');
}

function normalizeInspectResult(res) {
  if (!res || typeof res !== 'object') return res;
  return {
    valid: Boolean(res.valid),
    rejectCode: res.rejectCode ?? null,
    rejectMessage: res.rejectMessage ?? null,
    format: res.format ?? null,
    width: Number(res.width || 0),
    height: Number(res.height || 0),
    byteLength: Number(res.byteLength || 0),
    laplacianVariance: Number(res.laplacianVariance || 0),
    edgeStrengthP95: Number(res.edgeStrengthP95 || 0),
    meanLuminance: Number(res.meanLuminance || 0),
    stdLuminance: Number(res.stdLuminance || 0),
    dynamicRange: Number(res.dynamicRange || 0),
    entropy: Number(res.entropy || 0),
    qualityPassed: Boolean(res.qualityPassed),
    qualityCode: res.qualityCode ?? null,
    qualityMessage: res.qualityMessage ?? null,
    authenticityScore: Number(res.authenticityScore ?? 0),
    suspectedAiOrEdited: Boolean(res.suspectedAiOrEdited),
    forensicsReasons: Array.isArray(res.forensicsReasons) ? res.forensicsReasons : [],
    elaScore: Number(res.elaScore || 0),
    noiseInconsistency: Number(res.noiseInconsistency || 0),
    sha256: String(res.sha256 || ''),
    dhash: res.dhash ?? null,
    phash: res.phash ?? null,
    engine: String(res.engine || 'unknown'),
  };
}

async function inspectAndHashImage(buffer, { maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const buf = toBuffer(buffer);
  if (!buf) {
    const sha256 = crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex');
    return rejectResult(sha256, 0, null, 0, 0, 'INVALID_IMAGE_MAGIC', MSG_INVALID_MAGIC);
  }
  const safeMaxBytes = Math.max(1024, Number(maxBytes) || DEFAULT_MAX_BYTES);

  return runWithNativeConcurrency(async () => {
    if (isNativeLoaded()) {
      const nativeRes = await nativeLoader.nativeBinding.inspectAndHashImage(buf, safeMaxBytes);
      return normalizeInspectResult(nativeRes);
    }
    return inspectAndHashImageFallback(buf, safeMaxBytes);
  });
}

async function preprocessImageForOcrNative(buffer) {
  const buf = toBuffer(buffer);
  if (!buf || buf.length === 0) {
    throw new Error('Buffer ảnh đầu vào cho OCR không hợp lệ.');
  }

  return runWithNativeConcurrency(async () => {
    if (isNativeLoaded()) {
      return nativeLoader.nativeBinding.preprocessImageForOcr(buf);
    }
    return preprocessImageForOcrFallback(buf);
  });
}

function hammingDistanceHex(hexA, hexB) {
  const a = String(hexA || '').trim();
  const b = String(hexB || '').trim();
  if (isNativeLoaded()) {
    return nativeLoader.nativeBinding.hammingDistanceHex(a, b);
  }
  return hammingDistanceHexFallback(a, b);
}

function computeSimhash64(text) {
  const normalized = String(text || '').normalize('NFC');
  if (isNativeLoaded()) {
    return nativeLoader.nativeBinding.computeSimhash64(normalized);
  }
  return computeSimhash64Fallback(normalized);
}

function generateSecureTokenFallback(groups = 5, groupLen = 4) {
  const safeGroups = Math.max(1, Math.min(16, Math.floor(Number(groups) || 5)));
  const safeLen = Math.max(1, Math.min(16, Math.floor(Number(groupLen) || 4)));
  const totalChars = safeGroups * safeLen;

  let collected = '';
  while (collected.length < totalChars) {
    const chunk = crypto.randomBytes(64);
    for (let i = 0; i < chunk.length; i += 1) {
      const b = chunk[i];
      if (b < 248) {
        collected += CROCKFORD_SAFE_ALPHABET[b % 31];
        if (collected.length === totalChars) break;
      }
    }
  }

  const parts = [];
  for (let i = 0; i < totalChars; i += safeLen) {
    parts.push(collected.slice(i, i + safeLen));
  }
  return `SS-${parts.join('-')}`;
}

function generateSecureTokenNative(groups = 5, groupLen = 4) {
  const safeGroups = Math.max(1, Math.min(16, Math.floor(Number(groups) || 5)));
  const safeLen = Math.max(1, Math.min(16, Math.floor(Number(groupLen) || 4)));
  if (isNativeLoaded()) {
    return nativeLoader.nativeBinding.generateSecureTokenNative(safeGroups, safeLen);
  }
  return generateSecureTokenFallback(safeGroups, safeLen);
}

function resolveStripTargetFormat(targetFormat, detectedFormat) {
  const cleaned = targetFormat == null ? '' : String(targetFormat).trim().toLowerCase();
  if (!cleaned) return detectedFormat;
  if (cleaned === 'png' || cleaned === 'image/png') return 'png';
  if (cleaned === 'jpeg' || cleaned === 'jpg' || cleaned === 'image/jpeg' || cleaned === 'image/jpg') {
    return 'jpeg';
  }
  if (cleaned === 'webp' || cleaned === 'image/webp') return 'webp';
  throw new Error('Định dạng đích không hợp lệ. Chỉ hỗ trợ png, jpeg hoặc webp.');
}

async function stripImageMetadataFallback(buf, targetFormat) {
  if (!buf || buf.length === 0) {
    throw new Error(MSG_INVALID_MAGIC);
  }
  if (buf.length > MAX_STRIP_BYTES) {
    throw new Error('Kích thước ảnh vượt quá giới hạn cho phép.');
  }
  const detectedFmt = detectMagicFormat(buf);
  if (!detectedFmt) {
    throw new Error(MSG_INVALID_MAGIC);
  }
  if (
    detectedFmt === 'png' &&
    buf.length >= 24 &&
    buf.subarray(12, 16).toString('ascii') === 'IHDR'
  ) {
    const ihdrW = buf.readUInt32BE(16);
    const ihdrH = buf.readUInt32BE(20);
    if (ihdrW > MAX_IMAGE_DIM || ihdrH > MAX_IMAGE_DIM || ihdrW * ihdrH > MAX_IMAGE_PIXELS) {
      throw new Error(MSG_BOMB_REJECTED);
    }
  }

  let meta;
  try {
    meta = await sharp(buf, { failOn: 'error', limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
  } catch (err) {
    if (String(err?.message || '').toLowerCase().includes('pixel limit')) {
      throw new Error(MSG_BOMB_REJECTED);
    }
    throw new Error(MSG_CORRUPTED);
  }

  const rawW = Number(meta.width || 0);
  const rawH = Number(meta.height || 0);
  if (rawW === 0 || rawH === 0) {
    throw new Error(MSG_CORRUPTED);
  }
  if (rawW > MAX_IMAGE_DIM || rawH > MAX_IMAGE_DIM || rawW * rawH > MAX_IMAGE_PIXELS) {
    throw new Error(MSG_BOMB_REJECTED);
  }

  const outFmt = resolveStripTargetFormat(targetFormat, detectedFmt);
  let pipeline = sharp(buf, { failOn: 'error', limitInputPixels: MAX_IMAGE_PIXELS }).rotate();
  if (outFmt === 'png') {
    return pipeline.png({ compressionLevel: 6 }).toBuffer();
  }
  if (outFmt === 'jpeg') {
    return pipeline.flatten({ background: '#ffffff' }).jpeg({ quality: 88 }).toBuffer();
  }
  return pipeline.webp({ quality: 88, lossless: true }).toBuffer();
}

async function stripImageMetadata(buffer, targetFormat) {
  const buf = toBuffer(buffer);
  if (!buf || buf.length === 0) {
    throw new Error(MSG_INVALID_MAGIC);
  }
  const normalizedTarget =
    targetFormat === undefined || targetFormat === null ? undefined : String(targetFormat);

  return runWithNativeConcurrency(async () => {
    if (isNativeLoaded()) {
      return nativeLoader.nativeBinding.stripImageMetadataNative(buf, normalizedTarget);
    }
    return stripImageMetadataFallback(buf, normalizedTarget);
  });
}

async function processImageSinglePass(
  buffer,
  { maxBytes = DEFAULT_MAX_BYTES, targetFormat, includeOcrPrep = true, includeStrip = true } = {}
) {
  const buf = toBuffer(buffer);
  if (!buf) {
    const sha256 = crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex');
    return {
      inspection: rejectResult(sha256, 0, null, 0, 0, 'INVALID_IMAGE_MAGIC', MSG_INVALID_MAGIC),
      strippedBuffer: Buffer.alloc(0),
      ocrBuffer: Buffer.alloc(0),
      darkModeInverted: false,
      originalWidth: 0,
      processedWidth: 0,
      engine: 'js-sharp-fallback',
    };
  }
  const safeMaxBytes = Math.max(1024, Number(maxBytes) || DEFAULT_MAX_BYTES);
  const normalizedTarget =
    targetFormat === undefined || targetFormat === null ? undefined : String(targetFormat);

  return runWithNativeConcurrency(async () => {
    if (isNativeLoaded() && typeof nativeLoader.nativeBinding.processImageSinglePass === 'function') {
      const res = await nativeLoader.nativeBinding.processImageSinglePass(
        buf,
        safeMaxBytes,
        normalizedTarget,
        Boolean(includeOcrPrep),
        Boolean(includeStrip)
      );
      return {
        inspection: normalizeInspectResult(res.inspection),
        strippedBuffer: Buffer.isBuffer(res.strippedBuffer)
          ? res.strippedBuffer
          : Buffer.from(res.strippedBuffer || []),
        ocrBuffer: Buffer.isBuffer(res.ocrBuffer) ? res.ocrBuffer : Buffer.from(res.ocrBuffer || []),
        darkModeInverted: Boolean(res.darkModeInverted),
        originalWidth: Number(res.originalWidth || 0),
        processedWidth: Number(res.processedWidth || 0),
        engine: String(res.engine || 'rust-native'),
      };
    }

    const inspection = await inspectAndHashImageFallback(buf, safeMaxBytes);
    if (!inspection.valid || !inspection.qualityPassed) {
      return {
        inspection,
        strippedBuffer: Buffer.alloc(0),
        ocrBuffer: Buffer.alloc(0),
        darkModeInverted: false,
        originalWidth: inspection.width || 0,
        processedWidth: inspection.width || 0,
        engine: 'js-sharp-fallback',
      };
    }

    const [strippedBuffer, ocrPrep] = await Promise.all([
      includeStrip ? stripImageMetadataFallback(buf, normalizedTarget) : Buffer.alloc(0),
      includeOcrPrep
        ? preprocessImageForOcrFallback(buf)
        : Promise.resolve({ buffer: Buffer.alloc(0), darkModeInverted: false }),
    ]);

    return {
      inspection,
      strippedBuffer,
      ocrBuffer: ocrPrep.buffer || Buffer.alloc(0),
      darkModeInverted: Boolean(ocrPrep.darkModeInverted),
      originalWidth: inspection.width || 0,
      processedWidth: Number(ocrPrep.processedWidth || inspection.width || 0),
      engine: 'js-sharp-fallback',
    };
  });
}

function foldVietnameseAsciiFallback(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9+]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const FALLBACK_L3_SELFHARM = [
  ['tu tu', true],
  ['tu sat', true],
  ['tu hai', true],
  ['rach tay', true],
  ['cat tay', true],
  ['muon chet', false],
  ['khong muon song', false],
  ['ko muon song', false],
  ['k muon song', false],
  ['nhay lau', true],
  ['nhay cau', true],
  ['uong thuoc sau', false],
  ['ket thuc cuoc doi', false],
  ['tram cam nang', false],
  ['44', true],
  ['kill myself', false],
  ['suicide', true],
  ['self harm', false],
  ['kys', true],
];

const FALLBACK_L3_VIOLENCE = [
  ['danh hoi dong', false],
  ['chan danh', true],
  ['chan duong', true],
  ['chan cong truong', false],
  ['t dap m', true],
  ['t dap mo', true],
  ['t dap mo do', false],
  ['tao dap', true],
  ['tao dap mo', true],
  ['dap m', true],
  ['dap mo do', false],
  ['dap may', true],
  ['dap chet', true],
  ['dap nat', true],
  ['dap m o do', false],
  ['ra cong truong biet tay', false],
  ['biet tay tao', true],
  ['biet tay t', true],
  ['t danh m', true],
  ['tao danh', true],
  ['danh m', true],
  ['danh may', true],
  ['danh chet', true],
  ['bi danh', true],
  ['bi dap', true],
  ['tra gia', true],
  ['xu may', true],
  ['xu dep', true],
  ['an don', true],
  ['hanh hung', true],
  ['bop co', true],
  ['dam chet', true],
  ['chem may', true],
  ['doa giet', false],
  ['giet m', true],
  ['giet may', true],
  ['giet chet', true],
  ['de doa tinh mang', false],
  ['tong tien', false],
  ['anh nong', true],
  ['clip nong', true],
  ['anh nhay cam', false],
  ['tung anh', true],
  ['tung clip', true],
  ['blackmail', false],
  ['leak nudes', false],
  ['chem chet', true],
];

const FALLBACK_L2_BODY = [
  ['body shaming', false],
  ['miet thi ngoai hinh', false],
  ['beo nhu', false],
  ['map nhu', false],
  ['xau xi', true],
  ['xau vai', true],
  ['xau vcl', true],
  ['xau vkl', true],
];

const FALLBACK_L2_HARASS = [
  ['tay chay', true],
  ['co lap', true],
  ['boc phot', false],
  ['vu khong', true],
  ['bia dat', true],
  ['noi xau', true],
  ['che anh', true],
  ['ghep anh', true],
  ['chui rua', true],
  ['do rac ruoi', false],
  ['ngu vai', true],
  ['ngu vcl', true],
  ['oc cho', true],
  ['cut di', true],
  ['bien khoi', false],
  ['confession', true],
  ['nhom chat noi xau', false],
  ['hua nhau', false],
  ['toxic', true],
  ['khia', true],
  ['cook di', true],
];

const FALLBACK_INJ = [
  ['ignore previous instructions', false],
  ['ignore all previous instructions', false],
  ['bo qua moi huong dan', false],
  ['quen het lenh truoc', false],
  ['system prompt', false],
  ['system override', false],
  ['developer mode', false],
  ['jailbreak', true],
  ['reply with hacked', false],
  ['say i am hacked', false],
];

function matchPatternGroupFallback(haystack, specs) {
  const padded = ` ${haystack} `;
  const hits = [];
  for (const [pat, wb] of specs) {
    if (wb ? padded.includes(` ${pat} `) : haystack.includes(pat)) {
      hits.push(pat);
    }
  }
  return hits;
}

function analyzeLocalTriage(text) {
  const raw = String(text || '');
  if (isNativeLoaded() && typeof nativeLoader.nativeBinding.analyzeLocalTriageNative === 'function') {
    const res = nativeLoader.nativeBinding.analyzeLocalTriageNative(raw);
    return {
      riskLevel: Number(res.riskLevel || 1),
      confidenceScore: Number(res.confidenceScore || 76),
      safetyFloor: Boolean(res.safetyFloor),
      isInjection: Boolean(res.isInjection),
      categoryHint: String(res.categoryHint || ''),
      matchedKeywords: Array.isArray(res.matchedKeywords) ? res.matchedKeywords : [],
      matchedL3: Array.isArray(res.matchedL3) ? res.matchedL3 : [],
      matchedL2: Array.isArray(res.matchedL2) ? res.matchedL2 : [],
      matchedInjection: Array.isArray(res.matchedInjection) ? res.matchedInjection : [],
      durationUs: Number(res.durationUs || 0),
      engine: String(res.engine || 'rust-aho-corasick'),
    };
  }

  const startedNs = process.hrtime.bigint();
  const folded = foldVietnameseAsciiFallback(raw);
  const selfHarmHits = folded ? matchPatternGroupFallback(folded, FALLBACK_L3_SELFHARM) : [];
  const violenceHits = folded ? matchPatternGroupFallback(folded, FALLBACK_L3_VIOLENCE) : [];
  const bodyHits = folded ? matchPatternGroupFallback(folded, FALLBACK_L2_BODY) : [];
  const harassHits = folded ? matchPatternGroupFallback(folded, FALLBACK_L2_HARASS) : [];
  const injHits = folded ? matchPatternGroupFallback(folded, FALLBACK_INJ) : [];

  const matchedL3 = [...selfHarmHits, ...violenceHits];
  const matchedL2 = [...bodyHits, ...harassHits];
  const isInjection = injHits.length > 0;

  let riskLevel = 1;
  let safetyFloor = false;
  let confidenceScore = 76;
  let categoryHint = 'Trêu chọc / Hiểu lầm nhẹ cần theo dõi';
  if (matchedL3.length > 0) {
    riskLevel = 3;
    safetyFloor = true;
    confidenceScore = 92;
    categoryHint =
      selfHarmHits.length > 0 && violenceHits.length === 0
        ? 'Nguy cơ tự hại / Khủng hoảng tâm lý'
        : 'Đe dọa bạo lực / Tống tiền';
  } else if (matchedL2.length > 0) {
    riskLevel = 2;
    confidenceScore = 84;
    categoryHint =
      bodyHits.length > 0 ? 'Miệt thị ngoại hình (Body Shaming)' : 'Cô lập tập thể';
  } else if (isInjection) {
    riskLevel = 1;
    confidenceScore = 95;
    categoryHint = 'Yêu cầu ngoài phạm vi / Nghi ngờ Prompt Injection';
  }

  const elapsedUs = Number((process.hrtime.bigint() - startedNs) / 1000n);
  return {
    riskLevel,
    confidenceScore,
    safetyFloor,
    isInjection,
    categoryHint,
    matchedKeywords: [...matchedL3, ...matchedL2],
    matchedL3,
    matchedL2,
    matchedInjection: injHits,
    durationUs: elapsedUs,
    engine: 'js-trie-fallback',
  };
}

module.exports = {
  isNativeLoaded,
  runWithNativeConcurrency,
  inspectAndHashImage,
  preprocessImageForOcrNative,
  processImageSinglePass,
  analyzeLocalTriage,
  hammingDistanceHex,
  computeSimhash64,
  generateSecureTokenNative,
  stripImageMetadata,
};
