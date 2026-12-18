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
    const meta = await sharp(imageBuffer, { failOn: 'none' }).rotate().metadata();
    const origWidth = Number(meta.width || 0);
    const targetW =
      origWidth > 0 && origWidth < 1200
        ? Math.min(2200, origWidth * 2)
        : Math.min(2200, origWidth || 1200);
    const processedBuffer = await sharp(imageBuffer, { failOn: 'none' })
      .rotate()
      .flatten({ background: '#ffffff' })
      .resize({ width: targetW, kernel: sharp.kernel.lanczos3 })
      .grayscale()
      .normalize()
      .extend({ top: 16, bottom: 16, left: 16, right: 16, background: '#ffffff' })
      .png({ compressionLevel: 6 })
      .toBuffer();

    return {
      buffer: processedBuffer,
      darkModeInverted: false,
      originalWidth: origWidth,
      processedWidth: targetW,
      engine: 'sharp-fallback',
    };
  });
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

  async function recognizeWithWasmPool(pngBuffer) {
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

      // Auto fallback sang PSM 3 (AUTO) nếu confidence < 60% hoặc rỗng
      if (bestConf < 60 || bestText.length < 4) {
        await slot.worker.setParameters({
          tessedit_pageseg_mode: PSM.AUTO,
          user_defined_dpi: '300',
          preserve_interword_spaces: '1',
        });
        const retry = await slot.worker.recognize(pngBuffer);
        const retryText = cleanOcrText(retry?.data?.text || '');
        const retryConf = Math.max(0, Math.min(100, Math.round(Number(retry?.data?.confidence || 0))));
        if (
          (retryText.length > bestText.length && retryConf >= bestConf - 5) ||
          (retryConf > bestConf + 8 && retryText.length >= 4)
        ) {
          bestText = retryText;
          bestConf = retryConf;
        }
      }

      return { text: bestText, confidence: bestConf, backend: 'tesseract-wasm-pool' };
    } finally {
      releaseWorkerSlot(slot);
    }
  }

  async function recognizeWithNativeCli(pngBuffer) {
    const rawPrimary = await runNativeTesseractCli(pngBuffer, { lang: 'vie', psm: 6 });
    let bestText = cleanOcrText(rawPrimary);
    let estConf = bestText.length >= 6 ? 90 : bestText.length > 0 ? 60 : 0;

    if (bestText.length < 4) {
      const rawRetry = await runNativeTesseractCli(pngBuffer, { lang: 'vie', psm: 3 });
      const retryText = cleanOcrText(rawRetry);
      if (retryText.length > bestText.length) {
        bestText = retryText;
        estConf = bestText.length >= 6 ? 88 : 65;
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

    const rec = await runBounded(async () => {
      if (useNativeCli) {
        try {
          return await recognizeWithNativeCli(preprocessed.buffer);
        } catch {
          return recognizeWithWasmPool(preprocessed.buffer);
        }
      }
      return recognizeWithWasmPool(preprocessed.buffer);
    });

    const totalMs = Math.max(1, Date.now() - startedAt);
    return {
      text: rec.text,
      confidence: rec.confidence,
      ocrConfidence: rec.confidence,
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
  createOcrService,
};
