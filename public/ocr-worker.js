/* SafeSchool AI Web Worker — Non-blocking client image telemetry & compression */
'use strict';

self.onmessage = async (event) => {
  const { id, buffer, mimeType, maxWidth = 1280, maxHeight = 3600, quality = 0.82 } = event.data || {};
  if (!id || !buffer) return;

  try {
    const blob = new Blob([buffer], { type: mimeType || 'image/png' });
    const originalBytes = blob.size;
    if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') {
      self.postMessage({ id, fallback: true });
      return;
    }

    const bitmap = await createImageBitmap(blob);
    const origW = bitmap.width || 0;
    const origH = bitmap.height || 0;

    // Ước lượng độ sáng trung bình nhanh trên thumbnail 96x96 để gợi ý Dark Mode cho UI
    let meanLuminance = 255;
    try {
      const thumbW = Math.min(96, Math.max(1, origW));
      const thumbH = Math.min(96, Math.max(1, origH));
      const thumbCanvas = new OffscreenCanvas(thumbW, thumbH);
      const tCtx = thumbCanvas.getContext('2d', { willReadFrequently: true });
      if (tCtx) {
        tCtx.fillStyle = '#ffffff';
        tCtx.fillRect(0, 0, thumbW, thumbH);
        tCtx.drawImage(bitmap, 0, 0, thumbW, thumbH);
        const px = tCtx.getImageData(0, 0, thumbW, thumbH).data;
        let sum = 0;
        const count = px.length / 4;
        for (let i = 0; i < px.length; i += 4) {
          sum += 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
        }
        if (count > 0) meanLuminance = Math.round(sum / count);
      }
    } catch {}

    // Chỉ giới hạn chiều ngang (maxWidth) và chiều cao cuộn quá dài (maxHeight)
    // để ảnh chụp màn hình điện thoại dọc (vd 1080x2400) không bị thu hẹp ngang làm mờ dấu tiếng Việt
    const needsResize = origW > maxWidth || origH > maxHeight;
    if (originalBytes <= 350 * 1024 && !needsResize) {
      bitmap.close();
      self.postMessage({
        id,
        keepOriginal: true,
        width: origW,
        height: origH,
        meanLuminance,
        isDarkModeHint: meanLuminance < 128,
      });
      return;
    }

    let outW = origW;
    let outH = origH;
    if (needsResize) {
      const ratioW = origW > maxWidth ? maxWidth / origW : 1;
      const ratioH = origH > maxHeight ? maxHeight / origH : 1;
      const ratio = Math.min(ratioW, ratioH);
      outW = Math.max(1, Math.round(origW * ratio));
      outH = Math.max(1, Math.round(origH * ratio));
    }

    const canvas = new OffscreenCanvas(outW, outH);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, outW, outH);
    ctx.drawImage(bitmap, 0, 0, outW, outH);
    bitmap.close();

    let outBlob = await canvas.convertToBlob({ type: 'image/webp', quality }).catch(() => null);
    if (!outBlob || (outBlob.size >= originalBytes && !needsResize)) {
      if (!outBlob) {
        outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.82 }).catch(() => null);
      }
    }

    if (!outBlob || (outBlob.size >= originalBytes && !needsResize)) {
      self.postMessage({
        id,
        keepOriginal: true,
        width: origW,
        height: origH,
        meanLuminance,
        isDarkModeHint: meanLuminance < 128,
      });
      return;
    }

    const outBuf = await outBlob.arrayBuffer();
    self.postMessage(
      {
        id,
        keepOriginal: false,
        buffer: outBuf,
        mimeType: outBlob.type || 'image/webp',
        width: outW,
        height: outH,
        optimizedBytes: outBlob.size,
        meanLuminance,
        isDarkModeHint: meanLuminance < 128,
      },
      [outBuf]
    );
  } catch {
    self.postMessage({ id, fallback: true });
  }
};
