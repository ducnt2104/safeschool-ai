'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const sharp = require('sharp');
const { createWorker } = require('tesseract.js');
const nativeCore = require('./nativeCore');

const DEFAULT_TESSDATA_DIR = path.join(os.tmpdir(), 'safeschool-tessdata-v1');

function ensureLocalTrainedData(targetDir = DEFAULT_TESSDATA_DIR) {
  fs.mkdirSync(targetDir, { recursive: true });

  const langPacks = [
    {
      code: 'vie',
      src: path.join(
        path.dirname(require.resolve('@tesseract.js-data/vie/package.json')),
        '4.0.0_best_int',
        'vie.traineddata.gz'
      ),
    },
    {
      code: 'eng',
      src: path.join(
        path.dirname(require.resolve('@tesseract.js-data/eng/package.json')),
        '4.0.0_best_int',
        'eng.traineddata.gz'
      ),
    },
  ];

  for (const pack of langPacks) {
    const dest = path.join(targetDir, `${pack.code}.traineddata.gz`);
    let needsCopy = !fs.existsSync(dest);
    if (!needsCopy) {
      try {
        needsCopy = fs.statSync(dest).size === 0;
      } catch {
        needsCopy = true;
      }
    }
    if (needsCopy) {
      const tmpDest = `${dest}.tmp-${process.pid}`;
      fs.copyFileSync(pack.src, tmpDest);
      fs.renameSync(tmpDest, dest);
    }
  }

  return targetDir;
}

/**
 * Tiền xử lý ảnh chụp màn hình Messenger / Zalo / Facebook / TikTok trước khi đưa vào Tesseract:
 * - Tự động nhận diện nền tối (Dark Mode) để đảo màu thành chữ đen nền trắng
 * - Co giãn kích thước tối ưu cho dấu tiếng Việt (upscale ảnh nhỏ, giới hạn ảnh quá lớn)
 * - Chuyển ảnh xám, tăng tương phản và làm nét nhẹ
 */
async function preprocessImageForOcrSharpFallback(imageBuffer) {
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
      for (let i = 0; i < flatGray.length; i += 1) {
        sum += flatGray[i];
      }
      avgLuminance = sum / flatGray.length;
    }
  } else {
    const channels = rawStats.channels || [];
    const rgbMeans = channels.slice(0, 3).map((c) => Number(c?.mean ?? 255));
    if (rgbMeans.length > 0) {
      avgLuminance = rgbMeans.reduce((sum, val) => sum + val, 0) / rgbMeans.length;
    }
  }
  const darkModeInverted = avgLuminance < 115;

  const origWidth = Number(meta.width || 0);
  let targetWidth = origWidth;
  if (origWidth > 0 && origWidth < 1000) {
    targetWidth = Math.min(2000, origWidth * 2);
  } else if (origWidth > 2000) {
    targetWidth = 2000;
  }

  let pipeline = sharp(imageBuffer, { failOn: 'none' }).rotate().flatten({
    background: darkModeInverted ? '#0f172a' : '#ffffff',
  });

  if (targetWidth > 0 && targetWidth !== origWidth) {
    pipeline = pipeline.resize({
      width: targetWidth,
      kernel: sharp.kernel.lanczos3,
      withoutEnlargement: false,
    });
  }

  pipeline = pipeline.grayscale();
  if (darkModeInverted) {
    pipeline = pipeline.negate({ alpha: false });
  }

  const processedBuffer = await pipeline
    .normalize()
    .linear(1.18, -12)
    .sharpen({ sigma: 0.75 })
    .png({ compressionLevel: 6 })
    .toBuffer();

  return {
    buffer: processedBuffer,
    darkModeInverted,
    originalWidth: origWidth,
    processedWidth: targetWidth || origWidth,
    engine: 'sharp-fallback',
  };
}

/**
 * Tiền xử lý ảnh chụp màn hình Messenger / Zalo / Facebook / TikTok hoàn toàn trên RAM (zero disk leak cho ảnh tải lên):
 * - Ưu tiên Rust nativeCore.preprocessImageForOcrNative (giới hạn đồng thời qua runWithNativeConcurrency)
 * - Tự động nhận diện nền tối (Dark Mode) để đảo màu thành chữ đen nền trắng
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
      // Fallback sang Sharp trên RAM nếu native không khả dụng
    }
  }

  const runBounded =
    typeof nativeCore.runWithNativeConcurrency === 'function'
      ? nativeCore.runWithNativeConcurrency
      : (fn) => fn();
  return runBounded(() => preprocessImageForOcrSharpFallback(imageBuffer));
}

function cleanOcrText(rawText) {
  return String(rawText || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line, idx, arr) => line.length > 0 || (idx > 0 && arr[idx - 1].length > 0))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function createOcrService(options = {}) {
  const enabled = options.enabled !== undefined ? Boolean(options.enabled) : process.env.OCR_ENABLED !== 'false';
  const tessdataDir = options.tessdataDir || DEFAULT_TESSDATA_DIR;

  let workerPromise = null;
  let queuePromise = Promise.resolve();

  async function getWorker() {
    if (!workerPromise) {
      workerPromise = (async () => {
        const localDir = ensureLocalTrainedData(tessdataDir);
        const worker = await createWorker('vie+eng', 1, {
          langPath: localDir,
          cachePath: localDir,
          gzip: true,
        });
        return worker;
      })().catch((err) => {
        workerPromise = null;
        throw err;
      });
    }
    return workerPromise;
  }

  function enqueue(taskFn) {
    const next = queuePromise.then(taskFn, taskFn);
    queuePromise = next.catch(() => {});
    return next;
  }

  async function extractText(imageBuffer) {
    if (!enabled) {
      return {
        text: '',
        confidence: 0,
        durationMs: 0,
        darkModeInverted: false,
        skipped: true,
      };
    }

    const startedAt = Date.now();
    const preprocessed = await preprocessImageForOcr(imageBuffer);
    const runBounded =
      typeof nativeCore.runWithNativeConcurrency === 'function'
        ? nativeCore.runWithNativeConcurrency
        : (fn) => fn();

    return enqueue(() =>
      runBounded(async () => {
        const worker = await getWorker();
        const { data } = await worker.recognize(preprocessed.buffer);
        const text = cleanOcrText(data?.text || '');
        const confidence = Math.max(0, Math.min(100, Math.round(Number(data?.confidence || 0))));
        return {
          text,
          confidence,
          durationMs: Date.now() - startedAt,
          darkModeInverted: preprocessed.darkModeInverted,
          engine: preprocessed.engine || 'sharp',
          skipped: false,
        };
      })
    );
  }

  async function terminate() {
    if (!workerPromise) return;
    const pending = workerPromise;
    workerPromise = null;
    try {
      const worker = await pending;
      await worker.terminate();
    } catch {
      // Bỏ qua lỗi khi đóng worker
    }
  }

  return {
    enabled,
    extractText,
    terminate,
    isReady: () => Boolean(workerPromise),
  };
}

module.exports = {
  ensureLocalTrainedData,
  preprocessImageForOcr,
  cleanOcrText,
  createOcrService,
};
