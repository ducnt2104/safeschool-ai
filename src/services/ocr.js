'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync, spawn } = require('node:child_process');
const sharp = require('sharp');
const { createWorker, PSM } = require('tesseract.js');
const nativeCore = require('./nativeCore');

const ASSETS_OCR_MODELS_DIR = path.join(__dirname, '..', '..', 'assets', 'ocr_models');
const DEFAULT_TESSDATA_DIR = path.join(os.tmpdir(), 'safeschool-tessdata-v2');

function hasValidGzTrainedData(dir, codes = ['vie', 'eng']) {
  if (!dir || !fs.existsSync(dir)) return false;
  return codes.every((code) => {
    const file = path.join(dir, `${code}.traineddata.gz`);
    try {
      return fs.existsSync(file) && fs.statSync(file).size > 1000;
    } catch {
      return false;
    }
  });
}

function resolveTrainedDataPath(code) {
  const bundled = path.join(ASSETS_OCR_MODELS_DIR, `${code}.traineddata.gz`);
  if (fs.existsSync(bundled) && fs.statSync(bundled).size > 1000) {
    return bundled;
  }
  const pkgName = code === 'vie' ? '@tesseract.js-data/vie/package.json' : '@tesseract.js-data/eng/package.json';
  return path.join(path.dirname(require.resolve(pkgName)), '4.0.0_best_int', `${code}.traineddata.gz`);
}

function ensureLocalTrainedData(targetDir) {
  if (!targetDir && hasValidGzTrainedData(ASSETS_OCR_MODELS_DIR)) {
    return ASSETS_OCR_MODELS_DIR;
  }
  const destDir = targetDir || DEFAULT_TESSDATA_DIR;
  fs.mkdirSync(destDir, { recursive: true });

  for (const code of ['vie', 'eng']) {
    const src = resolveTrainedDataPath(code);
    const dest = path.join(destDir, `${code}.traineddata.gz`);
    let needsCopy = !fs.existsSync(dest);
    if (!needsCopy) {
      try {
        needsCopy = fs.statSync(dest).size === 0;
      } catch {
        needsCopy = true;
      }
    }
    if (needsCopy && path.resolve(src) !== path.resolve(dest)) {
      const tmpDest = `${dest}.tmp-${process.pid}`;
      fs.copyFileSync(src, tmpDest);
      fs.renameSync(tmpDest, dest);
    }
  }

  return destDir;
}

function detectNativeTesseractCli() {
  if (process.env.OCR_USE_NATIVE_CLI === 'false') {
    return { available: false, hasVie: false };
  }
  try {
    const ver = spawnSync('tesseract', ['--version'], {
      timeout: 1500,
      windowsHide: true,
      encoding: 'utf8',
    });
    if (ver.status !== 0) return { available: false, hasVie: false };
    const langs = spawnSync('tesseract', ['--list-langs'], {
      timeout: 1500,
      windowsHide: true,
      encoding: 'utf8',
    });
    const out = `${langs.stdout || ''}\n${langs.stderr || ''}`.toLowerCase();
    return {
      available: true,
      hasVie: /\bvie\b/.test(out),
    };
  } catch {
    return { available: false, hasVie: false };
  }
}

function runNativeTesseractCli(pngBuffer, { lang = 'vie', psm = 6 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'tesseract',
      ['stdin', 'stdout', '-l', lang, '--psm', String(psm), '--dpi', '300', '-c', 'preserve_interword_spaces=1'],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      }
    );

    const outChunks = [];
    const errChunks = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill error
      }
      reject(new Error('Native Tesseract CLI timeout'));
    }, 10000);

    child.stdout.on('data', (chunk) => outChunks.push(chunk));
    child.stderr.on('data', (chunk) => errChunks.push(chunk));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`Tesseract CLI exited ${code}: ${Buffer.concat(errChunks).toString('utf8')}`));
        return;
      }
      resolve(Buffer.concat(outChunks).toString('utf8'));
    });

    child.stdin.end(pngBuffer);
  });
}

/**
 * Tiền xử lý ảnh chụp màn hình Messenger / Zalo / Facebook / TikTok hoàn toàn trên RAM (zero disk leak):
 * - Ưu tiên Rust nativeCore.preprocessImageForOcrNative (tính cả chroma-aware Dark Mode + 2x Lanczos3 + 16px white padding)
 */
async function preprocessImageForOcr(imageBuffer) {
  if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
    throw new Error('Buffer ảnh đầu vào cho OCR không hợp lệ.');
  }

  if (typeof nativeCore.preprocessImageForOcrNative === 'function') {
    try {
      const nativeResult = await nativeCore.preprocessImageForOcrNative(imageBuffer);
      if (nativeResult && Buffer.isBuffer(nativeResult.buffer) && nativeResult.buffer.length > 0) {
        return nativeResult;
      }
    } catch {
      // Fallback sang Sharp bên dưới
    }
  }

  const runBounded =
    typeof nativeCore.runWithNativeConcurrency === 'function'
      ? nativeCore.runWithNativeConcurrency
      : (fn) => fn();
  return runBounded(async () => {
    const base = sharp(imageBuffer, { failOn: 'none' }).rotate();
    const [meta, rawStats] = await Promise.all([base.metadata(), base.stats()]);
    let avgLuminance = 255;
    if (rawStats.isOpaque === false) {
      const flatGray = await sharp(imageBuffer, { failOn: 'none' })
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
      avgLuminance < 128 || (Number(rawStats.dominant?.r ?? 255) < 48 && avgLuminance < 148);

    const origWidth = Number(meta.width || 0);
    const origHeight = Number(meta.height || 0);
    const maxOrig = Math.max(origWidth, origHeight, 1);
    let targetW = origWidth;
    if (origWidth > 0 && origWidth < 1200) {
      const desiredScale = origWidth < 920 ? 2.4 : 2.1;
      const scale = Math.min(desiredScale, 2600 / maxOrig);
      targetW = Math.max(1, Math.round(origWidth * scale));
    } else if (maxOrig > 2600 && origWidth > 0) {
      targetW = Math.max(1, Math.round((origWidth * 2600) / maxOrig));
    } else if (!origWidth) {
      targetW = 1200;
    }

    let pipeline = sharp(imageBuffer, { failOn: 'none' })
      .rotate()
      .flatten({ background: darkModeInverted ? '#0f172a' : '#ffffff' });
    if (targetW > 0 && targetW !== origWidth) {
      pipeline = pipeline.resize({ width: targetW, kernel: sharp.kernel.lanczos3, withoutEnlargement: false });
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
      processedWidth: gw || targetW,
      engine: 'sharp-fallback',
    };
  });
}

function computeOcrGarbageRatio(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) {
    return { garbageRatio: 1, meaningfulLength: 0 };
  }
  const nonWs = trimmed.replace(/\s+/g, '');
  if (!nonWs) {
    return { garbageRatio: 1, meaningfulLength: 0 };
  }
  const meaningfulChars = (nonWs.match(/[\p{L}\p{N}]/gu) || []).length;
  const normalPunctChars = (nonWs.match(/[.,!?;:'"()\-–…/]/g) || []).length;
  const garbageChars = Math.max(0, nonWs.length - meaningfulChars - normalPunctChars);
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const noisySingleTokens = tokens.filter(
    (tok) => tok.length === 1 && !/^[\p{L}\p{N}]$/u.test(tok)
  ).length;
  const charRatio = garbageChars / nonWs.length;
  const tokenRatio = tokens.length > 0 ? noisySingleTokens / tokens.length : 0;
  const garbageRatio = Number(Math.min(1, Math.max(charRatio, tokenRatio)).toFixed(3));
  return {
    garbageRatio,
    meaningfulLength: meaningfulChars,
  };
}

const STATUS_BAR_CHROME_RE =
  /^(?:\s*(?:(?:[01]?\d|2[0-3]):[0-5]\d|4G|5G|LTE|Wi-?Fi|VoLTE|\d{1,3}%|[◀▶◄►●•°©®™✕✖✓☐|_-])\s*){2,}$/i;
const BATTERY_ICON_ONLY_RE = /^(?:[◀▶◄►●•°©®™✕✖✓☐|\s_-]|4G|5G|LTE|\d{1,3}%){1,4}$/i;

/**
 * Hậu xử lý văn bản tiếng Việt cục bộ:
 * - Chuẩn hóa Unicode về NFC
 * - Gỡ ký tự nhiễu rác biểu tượng trạng thái điện thoại (pin/sóng wifi/nút điều hướng rìa khung chat)
 */
function cleanOcrText(rawText) {
  const nfc = String(rawText || '').normalize('NFC').replace(/\r\n/g, '\n');
  const rawLines = nfc.split('\n');
  const cleanedLines = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    let line = rawLines[i]
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/[◀▶◄►©®™✓✕✖☐]+/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .trim();

    if (!line) {
      if (cleanedLines.length > 0 && cleanedLines[cleanedLines.length - 1] !== '') {
        cleanedLines.push('');
      }
      continue;
    }

    const isBoundaryLine = i === 0 || i === rawLines.length - 1;
    if (isBoundaryLine && (STATUS_BAR_CHROME_RE.test(line) || BATTERY_ICON_ONLY_RE.test(line))) {
      continue;
    }

    // Bỏ dòng chỉ gồm 1 ký tự nhiễu phi chữ/số đứng lẻ
    if (line.length <= 2 && !/[\p{L}\p{N}]/u.test(line)) {
      continue;
    }

    cleanedLines.push(line);
  }

  return cleanedLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .normalize('NFC');
}

function resolveWorkerPoolSize() {
  const parsed = Number.parseInt(String(process.env.OCR_WORKER_POOL_SIZE || '1'), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return Math.min(2, parsed);
}

function createOcrService(options = {}) {
  const enabled =
    options.enabled !== undefined ? Boolean(options.enabled) : process.env.OCR_ENABLED !== 'false';
  const tessdataDir = options.tessdataDir || (hasValidGzTrainedData(ASSETS_OCR_MODELS_DIR) ? ASSETS_OCR_MODELS_DIR : DEFAULT_TESSDATA_DIR);
  const poolSize = options.poolSize ? Math.max(1, Math.min(2, Number(options.poolSize))) : resolveWorkerPoolSize();
  const nativeCli = options.useNativeCli === false ? { available: false, hasVie: false } : detectNativeTesseractCli();
  const useNativeCli = Boolean(nativeCli.available && nativeCli.hasVie);

  const workerSlots = [];
  let slotWaiters = [];
  let warmedUp = false;
  let warmUpPromise = null;
  let cacheDirForWasm = null;

  function ensureCacheWritableDir() {
    if (cacheDirForWasm) return cacheDirForWasm;
    ensureLocalTrainedData(tessdataDir);
    fs.mkdirSync(DEFAULT_TESSDATA_DIR, { recursive: true });
    cacheDirForWasm = DEFAULT_TESSDATA_DIR;
    return cacheDirForWasm;
  }

  async function spawnWasmWorker() {
    const localLangDir = ensureLocalTrainedData(tessdataDir);
    const cacheDir = ensureCacheWritableDir();
    const worker = await createWorker('vie', 1, {
      langPath: localLangDir,
      cachePath: cacheDir,
      gzip: true,
    });
    await worker.setParameters({
      tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
      user_defined_dpi: '300',
      preserve_interword_spaces: '1',
    });
    return worker;
  }

  async function ensurePoolInitialized() {
    if (useNativeCli) {
      warmedUp = true;
      return;
    }
    if (!warmUpPromise) {
      warmUpPromise = (async () => {
        for (let i = workerSlots.length; i < poolSize; i += 1) {
          const w = await spawnWasmWorker();
          workerSlots.push({ worker: w, busy: false });
        }
        warmedUp = true;
      })().catch((err) => {
        warmUpPromise = null;
        throw err;
      });
    }
    await warmUpPromise;
  }

  async function acquireWorkerSlot() {
    await ensurePoolInitialized();
    const free = workerSlots.find((s) => !s.busy);
    if (free) {
      free.busy = true;
      return free;
    }
    return new Promise((resolve) => {
      slotWaiters.push((slot) => {
        slot.busy = true;
        resolve(slot);
      });
    });
  }

  function releaseWorkerSlot(slot) {
    if (!slot) return;
    const next = slotWaiters.shift();
    if (next) {
      next(slot);
      return;
    }
    slot.busy = false;
  }

  function scoreOcrCandidate(text, conf) {
    const clean = String(text || '').trim();
    if (!clean) return -1;
    const stats = computeOcrGarbageRatio(clean);
    const usefulChars = stats.meaningfulLength * Math.max(0.15, 1 - stats.garbageRatio);
    return usefulChars + Math.min(95, Math.max(0, Number(conf || 0))) * 0.35;
  }

  async function recognizeWithWasmPool(pngBuffer, darkModeInverted = false) {
    const slot = await acquireWorkerSlot();
    try {
      await slot.worker.setParameters({
        tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
        user_defined_dpi: '300',
        preserve_interword_spaces: '1',
      });
      const primary = await slot.worker.recognize(pngBuffer);
      let bestText = cleanOcrText(primary?.data?.text || '');
      let bestConf = Math.max(0, Math.min(100, Math.round(Number(primary?.data?.confidence || 0))));
      let bestStats = computeOcrGarbageRatio(bestText);
      let bestScore = scoreOcrCandidate(bestText, bestConf);

      // Ảnh chat nhiều bong bóng trái/phải hoặc tối màu thường bị PSM.SINGLE_BLOCK bỏ sót bong bóng đối diện;
      // tự động đối chiếu PSM.AUTO (và SPARSE_TEXT nếu vẫn ngắn/nhiều nhiễu) để giữ bản đọc đầy đủ nhất.
      const lineCount = bestText ? bestText.split('\n').filter(Boolean).length : 0;
      const shouldTryAuto =
        bestConf < 82 ||
        bestText.length < 36 ||
        bestStats.garbageRatio > 0.18 ||
        (darkModeInverted && lineCount <= 2);

      if (shouldTryAuto) {
        await slot.worker.setParameters({
          tessedit_pageseg_mode: PSM.AUTO,
          user_defined_dpi: '300',
          preserve_interword_spaces: '1',
        });
        const retryAuto = await slot.worker.recognize(pngBuffer);
        const autoText = cleanOcrText(retryAuto?.data?.text || '');
        const autoConf = Math.max(0, Math.min(100, Math.round(Number(retryAuto?.data?.confidence || 0))));
        const autoScore = scoreOcrCandidate(autoText, autoConf);
        if (autoScore > bestScore + 1.5 && autoText.length >= 4) {
          bestText = autoText;
          bestConf = autoConf;
          bestStats = computeOcrGarbageRatio(bestText);
          bestScore = autoScore;
        }
      }

      if (bestConf < 68 || bestText.length < 18 || bestStats.garbageRatio > 0.25) {
        await slot.worker.setParameters({
          tessedit_pageseg_mode: PSM.SPARSE_TEXT,
          user_defined_dpi: '300',
          preserve_interword_spaces: '1',
        });
        const retrySparse = await slot.worker.recognize(pngBuffer);
        const sparseText = cleanOcrText(retrySparse?.data?.text || '');
        const sparseConf = Math.max(0, Math.min(100, Math.round(Number(retrySparse?.data?.confidence || 0))));
        const sparseScore = scoreOcrCandidate(sparseText, sparseConf);
        if (sparseScore > bestScore + 2 && sparseText.length >= 4) {
          bestText = sparseText;
          bestConf = sparseConf;
        }
      }

      return { text: bestText, confidence: bestConf, backend: 'tesseract-wasm-pool' };
    } finally {
      releaseWorkerSlot(slot);
    }
  }

  async function recognizeWithNativeCli(pngBuffer, darkModeInverted = false) {
    const estimateCliConf = (text) => {
      const clean = String(text || '').trim();
      if (!clean) return 0;
      const stats = computeOcrGarbageRatio(clean);
      const base = clean.length >= 15 ? 88 : clean.length >= 6 ? 76 : 55;
      return Math.max(10, Math.min(95, Math.round(base * Math.max(0.25, 1 - stats.garbageRatio * 0.9))));
    };

    const rawPrimary = await runNativeTesseractCli(pngBuffer, { lang: 'vie', psm: 6 });
    let bestText = cleanOcrText(rawPrimary);
    let estConf = estimateCliConf(bestText);
    let bestScore = scoreOcrCandidate(bestText, estConf);
    const primaryStats = computeOcrGarbageRatio(bestText);
    const lineCount = bestText ? bestText.split('\n').filter(Boolean).length : 0;

    if (
      bestText.length < 36 ||
      primaryStats.garbageRatio > 0.18 ||
      estConf < 80 ||
      (darkModeInverted && lineCount <= 2)
    ) {
      const rawRetry = await runNativeTesseractCli(pngBuffer, { lang: 'vie', psm: 3 });
      const retryText = cleanOcrText(rawRetry);
      const retryConf = estimateCliConf(retryText);
      const retryScore = scoreOcrCandidate(retryText, retryConf);
      if (retryScore > bestScore + 1.5 && retryText.length >= 4) {
        bestText = retryText;
        estConf = retryConf;
        bestScore = retryScore;
      }
    }

    const midStats = computeOcrGarbageRatio(bestText);
    if (bestText.length < 18 || midStats.garbageRatio > 0.25 || estConf < 68) {
      const rawSparse = await runNativeTesseractCli(pngBuffer, { lang: 'vie', psm: 11 });
      const sparseText = cleanOcrText(rawSparse);
      const sparseConf = estimateCliConf(sparseText);
      if (scoreOcrCandidate(sparseText, sparseConf) > bestScore + 2 && sparseText.length >= 4) {
        bestText = sparseText;
        estConf = sparseConf;
      }
    }

    return { text: bestText, confidence: estConf, backend: 'tesseract-native-cli' };
  }

  async function extractText(imageBuffer, extractOptions = {}) {
    if (!enabled) {
      return {
        text: '',
        confidence: 0,
        ocrConfidence: 0,
        durationMs: 0,
        ocrDurationMs: 0,
        darkModeInverted: false,
        skipped: true,
      };
    }

    const startedAt = Date.now();
    const preprocessed =
      extractOptions?.preprocessed &&
      Buffer.isBuffer(extractOptions.preprocessed.buffer) &&
      extractOptions.preprocessed.buffer.length > 0
        ? extractOptions.preprocessed
        : await preprocessImageForOcr(imageBuffer);

    const runBounded =
      typeof nativeCore.runWithNativeConcurrency === 'function'
        ? nativeCore.runWithNativeConcurrency
        : (fn) => fn();

    const darkModeInverted = Boolean(preprocessed.darkModeInverted);
    const rec = await runBounded(async () => {
      if (useNativeCli) {
        try {
          return await recognizeWithNativeCli(preprocessed.buffer, darkModeInverted);
        } catch {
          return recognizeWithWasmPool(preprocessed.buffer, darkModeInverted);
        }
      }
      return recognizeWithWasmPool(preprocessed.buffer, darkModeInverted);
    });

    const totalMs = Math.max(1, Date.now() - startedAt);
    const qualityStats = computeOcrGarbageRatio(rec.text);
    const lowQuality =
      String(rec.text || '').trim().length < 15 ||
      Number(rec.confidence || 0) < 75 ||
      qualityStats.garbageRatio > 0.3;
    return {
      text: rec.text,
      confidence: rec.confidence,
      ocrConfidence: rec.confidence,
      garbageRatio: qualityStats.garbageRatio,
      meaningfulLength: qualityStats.meaningfulLength,
      lowQuality,
      durationMs: totalMs,
      ocrDurationMs: totalMs,
      darkModeInverted: Boolean(preprocessed.darkModeInverted),
      engine: `${preprocessed.engine || 'rust-native'}+${rec.backend}`,
      skipped: false,
    };
  }

  async function warmUp() {
    if (!enabled) return false;
    try {
      await ensurePoolInitialized();
      return true;
    } catch {
      return false;
    }
  }

  async function terminate() {
    warmedUp = false;
    const pendingWarm = warmUpPromise;
    warmUpPromise = null;
    if (pendingWarm) {
      await pendingWarm.catch(() => {});
    }
    const slots = workerSlots.splice(0, workerSlots.length);
    slotWaiters = [];
    for (const slot of slots) {
      try {
        await slot.worker.terminate();
      } catch {
        // Bỏ qua lỗi khi đóng worker
      }
    }
  }

  return {
    enabled,
    extractText,
    warmUp,
    terminate,
    isReady: () => (enabled ? useNativeCli || warmedUp : true),
    getStatus: () => ({
      enabled,
      ready: enabled ? useNativeCli || warmedUp : true,
      backend: !enabled ? 'disabled' : useNativeCli ? 'tesseract-native-cli' : 'tesseract-wasm-pool',
      poolSize: useNativeCli ? 1 : workerSlots.length || poolSize,
      modelsDir: tessdataDir,
    }),
  };
}

module.exports = {
  ASSETS_OCR_MODELS_DIR,
  ensureLocalTrainedData,
  preprocessImageForOcr,
  cleanOcrText,
  computeOcrGarbageRatio,
  createOcrService,
};
