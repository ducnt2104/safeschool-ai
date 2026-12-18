(() => {
  'use strict';

  const C = window.SafeSchoolCommon;
  const STORAGE_TOUR_DONE = 'safeschool_tour_done_v2';
  const TOKEN_GROUP_REGEX = /^SS-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}(?:-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}){4,5}$/;

  const state = {
    studentTab: 'analyzer',
    currentImageDataUrl: null,
    currentImageName: '',
    lastImageMeta: null,
    lastReport: null,
    lastAnalysis: null,
    lastCreatedToken: null,
    lastCreatedPin: '',
    activeTrackerCode: null,
    activeTrackerPin: '',
    activeTrackerStatus: 'NEW',
    selectedFeedbackRating: 5,
    lastTrackerMessagesSig: '',
    trackerRequestSeq: 0,
    trackerPendingExplicit: 0,
    trackerSendingMessage: false,
    chatPreviousInteractionId: null,
    chatHistory: [],
    analyzeAbortController: null,
    chatAbortController: null,
    breathingTimerId: null,
    calmBreathingRafId: null,
    calmBreathingRunning: false,
    calmBreathingElapsedBeforePauseMs: 0,
    calmBreathingStartedAtMs: 0,
    calmCyclesCompleted: 0,
    trackerPollTimerId: null,
  };

  function purgeLegacyBrowserTraces() {
    try {
      localStorage.removeItem('safeschool_my_tickets');
    } catch {
      // Ignore storage blocks
    }
  }

  function normalizeClientToken(raw) {
    const cleaned = String(raw || '')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '');
    const body = cleaned.startsWith('SS') ? cleaned.slice(2) : cleaned;
    if (
      !/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{20}(?:[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4})?$/.test(body)
    ) {
      return null;
    }
    const groups = body.match(/.{1,4}/g);
    const formatted = `SS-${groups.join('-')}`;
    return TOKEN_GROUP_REGEX.test(formatted) ? formatted : null;
  }

  function triggerPanicExit() {
    C.stopAllAmbientEffects?.();
    if (window.SafeSchoolBGM && typeof window.SafeSchoolBGM.stop === 'function') {
      window.SafeSchoolBGM.stop();
    }
    if (window.SafeSchoolSnow && typeof window.SafeSchoolSnow.stop === 'function') {
      window.SafeSchoolSnow.stop();
    }
    if (state.analyzeAbortController) {
      state.analyzeAbortController.abort();
      state.analyzeAbortController = null;
    }
    if (state.chatAbortController) {
      state.chatAbortController.abort();
      state.chatAbortController = null;
    }
    if (state.trackerPollTimerId) {
      window.clearInterval(state.trackerPollTimerId);
      state.trackerPollTimerId = null;
    }
    stopBreathingGuide(true);
    if (typeof stopCalmBreathing === 'function') {
      stopCalmBreathing(true);
    }

    for (const el of document.querySelectorAll('input, textarea')) {
      if (el.type === 'radio') {
        el.checked = el.value === 'ANONYMOUS';
      } else if (el.type === 'checkbox') {
        el.checked = false;
      } else {
        el.value = '';
      }
    }

    clearAttachedImage();

    state.currentImageDataUrl = null;
    state.currentImageName = '';
    state.lastImageMeta = null;
    state.lastReport = null;
    state.lastAnalysis = null;
    state.lastCreatedToken = null;
    state.lastCreatedPin = '';
    state.activeTrackerCode = null;
    state.activeTrackerPin = '';
    state.lastTrackerMessagesSig = '';
    state.chatPreviousInteractionId = null;
    state.chatHistory = [];

    const receiptCodeEl = document.getElementById('receipt-code');
    if (receiptCodeEl) receiptCodeEl.textContent = '';
    const receiptQr = document.getElementById('receipt-qr-canvas');
    if (receiptQr && receiptQr.getContext) {
      receiptQr.getContext('2d').clearRect(0, 0, receiptQr.width, receiptQr.height);
    }
    const trackerList = document.getElementById('student-messages-list');
    if (trackerList) trackerList.textContent = '';
    const chatList = document.getElementById('chat-messages');
    if (chatList) {
      for (const bubble of chatList.querySelectorAll('.chat-bubble')) bubble.remove();
    }

    try {
      sessionStorage.clear();
    } catch {
      // Ignore storage blocks
    }
    purgeLegacyBrowserTraces();

    window.location.replace('https://www.google.com');
  }

  async function loadServerConfig() {
    try {
      const data = await C.apiFetch('/api/config/status');
      const modelBadge = document.getElementById('header-model-badge');
      if (modelBadge && data.model) {
        modelBadge.textContent = data.model;
      }
    } catch {
      // Keep default model label
    }
  }

  // ==================== TAB NAVIGATION (DESKTOP + MOBILE BOTTOM BAR) ====================
  function switchStudentTab(tabName) {
    state.studentTab = tabName;
    const tabButtons = document.querySelectorAll('.student-tabs [role="tab"]');
    const mobileNavBtns = document.querySelectorAll('.mobile-bottom-nav [data-tab]');
    const panels = {
      analyzer: document.getElementById('panel-analyzer'),
      tracker: document.getElementById('panel-tracker'),
      handbook: document.getElementById('panel-handbook'),
      'calm-toolkit': document.getElementById('panel-calm-toolkit'),
    };

    for (const btn of tabButtons) {
      const btnTab = btn.id.replace('tab-', '');
      const selected = btnTab === tabName;
      btn.classList.toggle('is-active', selected);
      btn.setAttribute('aria-selected', String(selected));
      btn.setAttribute('tabindex', selected ? '0' : '-1');
    }

    for (const mBtn of mobileNavBtns) {
      mBtn.classList.toggle('is-active', mBtn.getAttribute('data-tab') === tabName);
    }

    for (const [key, panel] of Object.entries(panels)) {
      if (panel) panel.hidden = key !== tabName;
    }

    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function initNavigation() {
    const tabList = document.querySelector('.student-tabs');
    const tabs = tabList ? Array.from(tabList.querySelectorAll('[role="tab"]')) : [];

    tabs.forEach((tab, idx) => {
      tab.addEventListener('click', () => {
        switchStudentTab(tab.id.replace('tab-', ''));
      });
      tab.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault();
          const dir = e.key === 'ArrowRight' ? 1 : -1;
          const next = tabs[(idx + dir + tabs.length) % tabs.length];
          next.focus();
          switchStudentTab(next.id.replace('tab-', ''));
        }
      });
    });

    for (const mBtn of document.querySelectorAll('.mobile-bottom-nav [data-tab]')) {
      mBtn.addEventListener('click', () => {
        switchStudentTab(mBtn.getAttribute('data-tab'));
      });
    }
  }

  // ==================== IMAGE UPLOAD & WEB WORKER OPTIMIZATION ====================
  let ocrPrepWorker = null;
  let ocrPrepSeq = 0;

  function runOcrPrepInWorker(file) {
    return new Promise((resolve) => {
      if (typeof Worker !== 'function') {
        resolve({ fallback: true });
        return;
      }
      try {
        if (!ocrPrepWorker) {
          ocrPrepWorker = new Worker('/ocr-worker.js');
        }
        const id = ++ocrPrepSeq;
        const timer = window.setTimeout(() => resolve({ fallback: true }), 4500);
        const onMessage = (ev) => {
          if (!ev.data || ev.data.id !== id) return;
          window.clearTimeout(timer);
          ocrPrepWorker?.removeEventListener('message', onMessage);
          ocrPrepWorker?.removeEventListener('error', onError);
          resolve(ev.data);
        };
        const onError = () => {
          window.clearTimeout(timer);
          ocrPrepWorker?.removeEventListener('message', onMessage);
          ocrPrepWorker?.removeEventListener('error', onError);
          resolve({ fallback: true });
        };
        ocrPrepWorker.addEventListener('message', onMessage);
        ocrPrepWorker.addEventListener('error', onError);

        file
          .arrayBuffer()
          .then((buf) => {
            ocrPrepWorker.postMessage(
              { id, buffer: buf, mimeType: file.type, maxWidth: 1280, maxHeight: 3600, quality: 0.82 },
              [buf]
            );
          })
          .catch(() => {
            window.clearTimeout(timer);
            resolve({ fallback: true });
          });
      } catch {
        resolve({ fallback: true });
      }
    });
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Không thể đọc dữ liệu ảnh.'));
      reader.onload = () => resolve(String(reader.result || ''));
      reader.readAsDataURL(blob);
    });
  }

  async function optimizeImageFile(file) {
    const startedAt = performance.now();
    const allowed = ['image/png', 'image/jpeg', 'image/webp'];
    if (!allowed.includes(file.type)) {
      throw new Error(
        'Định dạng ảnh không hợp lệ. Chỉ chấp nhận ảnh chụp màn hình PNG, JPG hoặc WebP.'
      );
    }
    if (file.size > 8 * 1024 * 1024) {
      throw new Error('Ảnh vượt quá kích thước tối đa 8MB.');
    }

    const workerRes = await runOcrPrepInWorker(file);
    if (workerRes && !workerRes.fallback) {
      if (workerRes.keepOriginal) {
        const rawDataUrl = await blobToDataUrl(file);
        return {
          dataUrl: rawDataUrl,
          originalBytes: file.size,
          optimizedBytes: file.size,
          width: workerRes.width || 0,
          height: workerRes.height || 0,
          isDarkModeHint: Boolean(workerRes.isDarkModeHint),
          durationMs: Math.max(1, Math.round(performance.now() - startedAt)),
        };
      }
      if (workerRes.buffer) {
        const outBlob = new Blob([workerRes.buffer], { type: workerRes.mimeType || 'image/webp' });
        const outDataUrl = await blobToDataUrl(outBlob);
        return {
          dataUrl: outDataUrl,
          originalBytes: file.size,
          optimizedBytes: workerRes.optimizedBytes || outBlob.size,
          width: workerRes.width || 0,
          height: workerRes.height || 0,
          isDarkModeHint: Boolean(workerRes.isDarkModeHint),
          durationMs: Math.max(1, Math.round(performance.now() - startedAt)),
        };
      }
    }

    const rawDataUrl = await blobToDataUrl(file);
    return new Promise((resolve) => {
      const img = new Image();
      img.onerror = () => {
        resolve({
          dataUrl: rawDataUrl,
          originalBytes: file.size,
          optimizedBytes: Math.round(rawDataUrl.length * 0.75),
          width: 0,
          height: 0,
          isDarkModeHint: false,
          durationMs: Math.round(performance.now() - startedAt),
        });
      };
      img.onload = () => {
        const maxWidth = 1280;
        const maxHeight = 3600;
        let { naturalWidth: width, naturalHeight: height } = img;
        if (!width || !height) {
          width = img.width || maxWidth;
          height = img.height || maxWidth;
        }

        const needsResize = width > maxWidth || height > maxHeight;
        if (file.size <= 350 * 1024 && !needsResize) {
          resolve({
            dataUrl: rawDataUrl,
            originalBytes: file.size,
            optimizedBytes: file.size,
            width,
            height,
            isDarkModeHint: false,
            durationMs: Math.round(performance.now() - startedAt),
          });
          return;
        }

        if (needsResize) {
          const ratioW = width > maxWidth ? maxWidth / width : 1;
          const ratioH = height > maxHeight ? maxHeight / height : 1;
          const ratio = Math.min(ratioW, ratioH);
          width = Math.max(1, Math.round(width * ratio));
          height = Math.max(1, Math.round(height * ratio));
        }

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);

        let outUrl = canvas.toDataURL('image/webp', 0.82);
        if (!outUrl.startsWith('data:image/webp')) {
          outUrl = canvas.toDataURL('image/jpeg', 0.82);
        }

        const optimizedBytes = Math.round((outUrl.length - outUrl.indexOf(',') - 1) * 0.75);
        const finalUrl = optimizedBytes >= file.size && !needsResize ? rawDataUrl : outUrl;
        const finalBytes = finalUrl === rawDataUrl ? file.size : optimizedBytes;

        resolve({
          dataUrl: finalUrl,
          originalBytes: file.size,
          optimizedBytes: finalBytes,
          width,
          height,
          isDarkModeHint: false,
          durationMs: Math.max(1, Math.round(performance.now() - startedAt)),
        });
      };
      img.src = rawDataUrl;
    });
  }

  async function setAttachedImage(file) {
    const errorEl = document.getElementById('analyze-error');
    const compressMetaEl = document.getElementById('image-compress-meta');
    C.setInlineAlert(errorEl, '');
    try {
      const optimized = await optimizeImageFile(file);
      state.currentImageDataUrl = optimized.dataUrl;
      state.currentImageName = file.name || `anh-chup-${Date.now()}.webp`;
      state.lastImageMeta = optimized;
      document.getElementById('preview-img').src = optimized.dataUrl;
      document.getElementById('preview-filename').textContent = state.currentImageName;
      if (compressMetaEl) {
        const savedPct =
          optimized.originalBytes > optimized.optimizedBytes
            ? Math.round(
                ((optimized.originalBytes - optimized.optimizedBytes) / optimized.originalBytes) * 100
              )
            : 0;
        const dims = optimized.width && optimized.height ? `${optimized.width}×${optimized.height} · ` : '';
        const darkHint = optimized.isDarkModeHint ? ' · Nền tối (tự đảo màu OCR)' : '';
        compressMetaEl.textContent =
          savedPct > 0
            ? `${dims}${C.formatByteSize(optimized.originalBytes)} → ${C.formatByteSize(
                optimized.optimizedBytes
              )} (-${savedPct}%)${darkHint}`
            : `${dims}${C.formatByteSize(optimized.optimizedBytes)} · Sẵn sàng${darkHint}`;
        compressMetaEl.hidden = false;
      }
      document.getElementById('dropzone-empty').hidden = true;
      document.getElementById('dropzone-preview').hidden = false;
    } catch (err) {
      C.setInlineAlert(errorEl, err.message);
    }
  }

  function clearAttachedImage() {
    state.currentImageDataUrl = null;
    state.currentImageName = '';
    state.lastImageMeta = null;
    document.getElementById('image-input').value = '';
    document.getElementById('preview-img').src = '';
    document.getElementById('preview-filename').textContent = '';
    const compressMetaEl = document.getElementById('image-compress-meta');
    if (compressMetaEl) {
      compressMetaEl.textContent = '';
      compressMetaEl.hidden = true;
    }
    document.getElementById('dropzone-empty').hidden = false;
    document.getElementById('dropzone-preview').hidden = true;
  }

  function initImageDropzone() {
    const dropzone = document.getElementById('dropzone');
    const fileInput = document.getElementById('image-input');
    const removeBtn = document.getElementById('btn-remove-image');

    dropzone.addEventListener('click', (e) => {
      if (e.target.closest('#btn-remove-image')) return;
      fileInput.click();
    });

    dropzone.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && !e.target.closest('#btn-remove-image')) {
        e.preventDefault();
        fileInput.click();
      }
    });

    fileInput.addEventListener('change', () => {
      if (fileInput.files && fileInput.files[0]) {
        setAttachedImage(fileInput.files[0]);
      }
    });

    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('is-dragover');
    });
    dropzone.addEventListener('dragleave', () => {
      dropzone.classList.remove('is-dragover');
    });
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('is-dragover');
      const file = e.dataTransfer?.files?.[0];
      if (file) setAttachedImage(file);
    });

    removeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      clearAttachedImage();
    });

    document.addEventListener('paste', (e) => {
      if (state.studentTab !== 'analyzer') return;
      if (document.querySelector('dialog[open]')) return;
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.type && item.type.startsWith('image/')) {
          const blob = item.getAsFile();
          if (blob) {
            e.preventDefault();
            setAttachedImage(blob);
            C.showToast('Đã dán ảnh chụp màn hình từ clipboard.', 'success');
            break;
          }
        }
      }
    });
  }

  // ==================== 4-7-8 BREATHING WIDGET ====================
  function stopBreathingGuide(resetMessage = true) {
    if (state.breathingTimerId) {
      window.clearInterval(state.breathingTimerId);
      state.breathingTimerId = null;
    }
    const circle = document.getElementById('breathing-circle');
    const countdown = document.getElementById('breathing-countdown');
    const phaseEl = document.getElementById('breathing-phase');
    const btn = document.getElementById('btn-breathing-toggle');
    if (circle) circle.className = 'breathing-circle';
    if (countdown) countdown.textContent = '30s';
    if (resetMessage && phaseEl) {
      phaseEl.textContent =
        'Nếu tim đang đập nhanh, nhấn nút bên cạnh để hít thở cùng trợ lý.';
    }
    if (btn) btn.querySelector('span').textContent = 'Hít thở ngay';
  }

  function initBreathingGuide() {
    const toggleBtn = document.getElementById('btn-breathing-toggle');
    const circle = document.getElementById('breathing-circle');
    const countdown = document.getElementById('breathing-countdown');
    const phaseEl = document.getElementById('breathing-phase');
    if (!toggleBtn) return;

    const PHASES = [
      { end: 4, label: 'Hít vào chậm bằng mũi… (4 giây)', cls: 'phase-inhale' },
      { end: 11, label: 'Giữ hơi nhẹ nhàng… (7 giây)', cls: 'phase-hold' },
      { end: 19, label: 'Thở ra từ từ qua miệng… (8 giây)', cls: 'phase-exhale' },
      { end: 23, label: 'Hít vào lần 2 thật êm… (4 giây)', cls: 'phase-inhale' },
      { end: 30, label: 'Thở ra hết và thả lỏng vai… (7 giây)', cls: 'phase-exhale' },
    ];

    toggleBtn.addEventListener('click', () => {
      if (state.breathingTimerId) {
        stopBreathingGuide(true);
        return;
      }

      const startAt = Date.now();
      toggleBtn.querySelector('span').textContent = 'Dừng lại';

      const tick = () => {
        const elapsedSec = (Date.now() - startAt) / 1000;
        const remaining = Math.max(0, Math.ceil(30 - elapsedSec));
        if (countdown) countdown.textContent = `${remaining}s`;

        if (elapsedSec >= 30) {
          stopBreathingGuide(false);
          if (phaseEl) {
            phaseEl.textContent = 'Hoàn thành 30 giây. Nhịp tim của bạn đang ổn định hơn rồi.';
          }
          C.announceSR('Đã hoàn thành bài tập hít thở 30 giây.');
          return;
        }

        const currentPhase = PHASES.find((p) => elapsedSec < p.end) || PHASES[PHASES.length - 1];
        if (phaseEl && phaseEl.textContent !== currentPhase.label) {
          phaseEl.textContent = currentPhase.label;
        }
        if (circle) circle.className = `breathing-circle ${currentPhase.cls}`;
      };

      tick();
      state.breathingTimerId = window.setInterval(tick, 200);
    });
  }

  // ==================== GÓC BÌNH TĨNH & TỰ BẢO VỆ (OFFLINE 0-TOKEN TOOLKIT) ====================
  const CALM_RING_CIRCUMFERENCE = 465;
  const CALM_CYCLE_TOTAL_MS = 19000; // 4s hít + 7s giữ + 8s thở ra

  function renderCalmBreathingFrame(totalElapsedMs) {
    const progressEl = document.getElementById('calm-breathing-progress');
    const orbEl = document.getElementById('calm-orb');
    const secEl = document.getElementById('calm-orb-seconds');
    const phaseLabelEl = document.getElementById('calm-orb-phase');
    const instrEl = document.getElementById('calm-breathing-instruction');
    const cycleEl = document.getElementById('calm-cycle-count');
    if (!orbEl) return;

    const completedCycles = Math.floor(Math.max(0, totalElapsedMs) / CALM_CYCLE_TOTAL_MS);
    if (completedCycles !== state.calmCyclesCompleted) {
      state.calmCyclesCompleted = completedCycles;
      if (cycleEl) cycleEl.textContent = String(completedCycles);
    }

    const cycleMs = Math.max(0, totalElapsedMs) % CALM_CYCLE_TOTAL_MS;
    const overallFraction = cycleMs / CALM_CYCLE_TOTAL_MS;
    if (progressEl) {
      progressEl.setAttribute(
        'stroke-dashoffset',
        (CALM_RING_CIRCUMFERENCE * (1 - overallFraction)).toFixed(2)
      );
    }

    let phaseCls = 'is-inhale';
    let phaseTitle = 'Hít vào';
    let remainingSec = 4;
    let scale = 1;
    let instrText = 'Hít vào thật chậm bằng mũi trong 4 giây...';

    if (cycleMs < 4000) {
      const f = cycleMs / 4000;
      phaseCls = 'is-inhale';
      phaseTitle = 'Hít vào';
      remainingSec = Math.max(1, Math.ceil((4000 - cycleMs) / 1000));
      scale = 0.94 + 0.24 * f;
      instrText = 'Hít vào thật chậm bằng mũi, cảm nhận bụng phồng nhẹ (4 giây)...';
    } else if (cycleMs < 11000) {
      phaseCls = 'is-hold';
      phaseTitle = 'Giữ hơi';
      remainingSec = Math.max(1, Math.ceil((11000 - cycleMs) / 1000));
      scale = 1.18;
      instrText = 'Giữ hơi nhẹ nhàng, thả lỏng hai vai và cơ mặt (7 giây)...';
    } else {
      const f = (cycleMs - 11000) / 8000;
      phaseCls = 'is-exhale';
      phaseTitle = 'Thở ra';
      remainingSec = Math.max(1, Math.ceil((19000 - cycleMs) / 1000));
      scale = 1.18 - 0.24 * f;
      instrText = 'Thở ra êm qua miệng thật chậm, buông hết căng thẳng (8 giây)...';
    }

    orbEl.className = `calm-orb ${phaseCls}`;
    orbEl.style.transform = `scale(${scale.toFixed(4)})`;
    if (secEl) secEl.textContent = `${remainingSec}s`;
    if (phaseLabelEl) phaseLabelEl.textContent = phaseTitle;
    if (instrEl && instrEl.textContent !== instrText) {
      instrEl.textContent = instrText;
    }
  }

  function stopCalmBreathing(resetAll = false) {
    if (state.calmBreathingRafId) {
      window.cancelAnimationFrame(state.calmBreathingRafId);
      state.calmBreathingRafId = null;
    }
    if (state.calmBreathingRunning) {
      state.calmBreathingElapsedBeforePauseMs += Math.max(
        0,
        performance.now() - state.calmBreathingStartedAtMs
      );
      state.calmBreathingRunning = false;
    }

    const toggleLabel = document.getElementById('calm-toggle-label');
    if (toggleLabel) {
      toggleLabel.textContent = resetAll ? 'Bắt đầu hít thở 4-7-8' : 'Tiếp tục hít thở';
    }

    if (resetAll) {
      state.calmBreathingElapsedBeforePauseMs = 0;
      state.calmCyclesCompleted = 0;
      const orbEl = document.getElementById('calm-orb');
      const secEl = document.getElementById('calm-orb-seconds');
      const phaseLabelEl = document.getElementById('calm-orb-phase');
      const instrEl = document.getElementById('calm-breathing-instruction');
      const progressEl = document.getElementById('calm-breathing-progress');
      const cycleEl = document.getElementById('calm-cycle-count');
      if (orbEl) {
        orbEl.className = 'calm-orb';
        orbEl.style.transform = 'scale(1)';
      }
      if (secEl) secEl.textContent = '4-7-8';
      if (phaseLabelEl) phaseLabelEl.textContent = 'Sẵn sàng';
      if (instrEl) {
        instrEl.textContent =
          'Ngồi thả lỏng hai vai, chạm chân xuống sàn và nhấn Bắt đầu để thở cùng nhịp tròn.';
      }
      if (progressEl) {
        progressEl.setAttribute('stroke-dashoffset', String(CALM_RING_CIRCUMFERENCE));
      }
      if (cycleEl) cycleEl.textContent = '0';
    }
  }

  function initCalmToolkit() {
    const toggleBtn = document.getElementById('btn-calm-breathing-toggle');
    const resetBtn = document.getElementById('btn-calm-breathing-reset');
    const openReportBtn = document.getElementById('btn-calm-open-report');
    const openTrackerBtn = document.getElementById('btn-calm-open-tracker');

    if (openReportBtn) {
      openReportBtn.addEventListener('click', () => switchStudentTab('analyzer'));
    }
    if (openTrackerBtn) {
      openTrackerBtn.addEventListener('click', () => switchStudentTab('tracker'));
    }

    if (toggleBtn) {
      toggleBtn.addEventListener('click', () => {
        if (state.calmBreathingRunning) {
          stopCalmBreathing(false);
          return;
        }
        state.calmBreathingRunning = true;
        state.calmBreathingStartedAtMs = performance.now();
        const toggleLabel = document.getElementById('calm-toggle-label');
        if (toggleLabel) toggleLabel.textContent = 'Tạm dừng';

        const frameLoop = (now) => {
          if (!state.calmBreathingRunning) return;
          const totalElapsed =
            state.calmBreathingElapsedBeforePauseMs +
            Math.max(0, now - state.calmBreathingStartedAtMs);
          renderCalmBreathingFrame(totalElapsed);
          state.calmBreathingRafId = window.requestAnimationFrame(frameLoop);
        };
        state.calmBreathingRafId = window.requestAnimationFrame(frameLoop);
      });
    }

    if (resetBtn) {
      resetBtn.addEventListener('click', () => stopCalmBreathing(true));
    }
  }

  function registerPwaServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
    });
  }

  // ==================== STAGE PROGRESS & RESULT RENDERING ====================
  function updateAnalyzeStage(stageKey, labelText, percent) {
    const labelEl = document.getElementById('analyze-stage-label');
    const barEl = document.getElementById('analyze-progress-bar');
    const fillEl = document.getElementById('analyze-progress-fill');
    const pills = document.querySelectorAll('#analyze-loading .stage-pill');

    const clamped = Math.max(8, Math.min(100, Number(percent) || 0));
    if (labelEl && labelText) labelEl.textContent = labelText;
    if (barEl) barEl.setAttribute('aria-valuenow', String(Math.round(clamped)));
    if (fillEl) fillEl.style.transform = `scaleX(${clamped / 100})`;

    const order = ['optimize', 'ocr', 'scanning', 'first_aid', 'done'];
    const mappedKey = stageKey === 'dedup_hit' || stageKey === 'cache_hit' ? 'done' : stageKey;
    const currentIdx = order.indexOf(mappedKey);
    for (const pill of pills) {
      const pStage = pill.getAttribute('data-stage');
      const pIdx = order.indexOf(pStage);
      pill.classList.toggle('is-done', currentIdx > pIdx || mappedKey === 'done');
      pill.classList.toggle('is-active', currentIdx === pIdx && mappedKey !== 'done');
    }
  }

  function renderPartialAnalysis(fields) {
    if (!fields || typeof fields !== 'object') return;
    document.getElementById('analysis-empty-state').hidden = true;
    document.getElementById('analysis-result-content').hidden = false;

    if (fields.risk_level) {
      const lvl = Number(fields.risk_level);
      const risk = C.RISK_META[lvl] || C.RISK_META[1];
      document.getElementById('result-risk-banner').className = `risk-banner ${risk.cls}`;
      const badge = document.getElementById('result-risk-badge');
      badge.className = `risk-pill ${risk.cls}`;
      badge.textContent = risk.label;
      const isUrgent = lvl === 3;
      document.getElementById('result-crisis-alert').hidden = !isUrgent;
      document.getElementById('breathing-widget')?.classList.toggle('is-urgent', isUrgent);
    }

    if (Number.isFinite(Number(fields.confidence_score))) {
      document.getElementById('result-confidence').textContent = `Độ tin cậy AI: ${fields.confidence_score}%`;
    }
    if (fields.category) {
      document.getElementById('result-category').textContent = fields.category;
    }
    if (fields.psychological_first_aid) {
      document.getElementById('result-first-aid').textContent = fields.psychological_first_aid;
    }
    if (fields.evidence_excerpt) {
      document.getElementById('result-evidence-excerpt').textContent = `"${fields.evidence_excerpt}"`;
      document.getElementById('result-evidence-excerpt-block').hidden = false;
    }
    if (fields.detected_signals) {
      document.getElementById('result-signals').textContent = fields.detected_signals;
    }
    if (fields.legal_psych_impact) {
      document.getElementById('result-legal-impact').textContent = fields.legal_psych_impact;
      document.getElementById('result-legal-impact-block').hidden = false;
    }
    if (Array.isArray(fields.actionable_steps) && fields.actionable_steps.length > 0) {
      const stepsEl = document.getElementById('result-steps');
      stepsEl.textContent = '';
      for (const step of fields.actionable_steps) {
        const li = document.createElement('li');
        li.textContent = step;
        stepsEl.appendChild(li);
      }
    }
  }

  function renderReportOutcome(payload) {
    const { analysis, report, ocrText, ocrMeta, deduplication, latencyMs, cached, modelUsed } = payload;
    state.lastAnalysis = analysis;
    state.lastReport = report;

    const isOffTopic = Boolean(
      payload.is_off_topic || payload.blocked_by_firewall || analysis?.is_off_topic
    );
    const instantBannerEl = document.getElementById('instant-first-aid-banner');
    if (instantBannerEl && isOffTopic) {
      instantBannerEl.hidden = true;
    }

    const emptyEl = document.getElementById('analysis-empty-state');
    const contentEl = document.getElementById('analysis-result-content');
    const receiptEl = document.getElementById('ticket-receipt');
    const receiptCodeEl = document.getElementById('receipt-code');

    const banner = document.getElementById('result-risk-banner');
    const badge = document.getElementById('result-risk-badge');
    const dedupChip = document.getElementById('result-dedup-chip');
    const latencyEl = document.getElementById('result-latency-chip');
    const confidenceEl = document.getElementById('result-confidence');
    const categoryEl = document.getElementById('result-category');
    const crisisEl = document.getElementById('result-crisis-alert');
    const ocrBlock = document.getElementById('result-ocr-block');
    const ocrMetaEl = document.getElementById('result-ocr-meta');
    const ocrTextEl = document.getElementById('result-ocr-text');
    const firstAidEl = document.getElementById('result-first-aid');
    const excerptBlock = document.getElementById('result-evidence-excerpt-block');
    const excerptEl = document.getElementById('result-evidence-excerpt');
    const signalsEl = document.getElementById('result-signals');
    const legalBlock = document.getElementById('result-legal-impact-block');
    const legalEl = document.getElementById('result-legal-impact');
    const stepsEl = document.getElementById('result-steps');

    const riskLevel = Number(analysis.risk_level || report?.riskLevel || 1);
    const risk = C.RISK_META[riskLevel] || C.RISK_META[1];

    banner.className = `risk-banner ${risk.cls}`;
    badge.className = `risk-pill ${risk.cls}`;
    badge.textContent = risk.label;
    confidenceEl.textContent = `Độ tin cậy AI: ${analysis.confidence_score}%`;
    categoryEl.textContent = analysis.category;

    if (dedupChip) {
      if (deduplication?.isDuplicate) {
        dedupChip.textContent = `Tái sử dụng kết quả (${
          deduplication.duplicateOfCaseCode || deduplication.duplicateOfTokenId || 'Cache'
        })`;
        dedupChip.hidden = false;
      } else {
        dedupChip.hidden = true;
      }
    }

    if (latencyEl && Number.isFinite(latencyMs)) {
      latencyEl.textContent = cached
        ? `Tiết kiệm Token · ${latencyMs}ms`
        : `${(latencyMs / 1000).toFixed(2)}s · ${modelUsed || 'gemini-3.5-flash-lite'}`;
      latencyEl.hidden = false;
    }

    const isUrgent = riskLevel === 3;
    crisisEl.hidden = !isUrgent;
    document.getElementById('breathing-widget')?.classList.toggle('is-urgent', isUrgent);

    const hasImagePreview = Boolean(state.currentImageDataUrl) || Boolean(ocrText && ocrText.trim());
    const editInputEl = document.getElementById('ocr-quick-edit-input');
    const editWrapEl = document.getElementById('ocr-quick-edit-wrap');
    if (editWrapEl) editWrapEl.hidden = true;
    if (editInputEl) editInputEl.value = (ocrText || '').trim();

    if (ocrBlock && hasImagePreview) {
      ocrTextEl.textContent =
        ocrText && ocrText.trim()
          ? ocrText
          : 'Chưa đọc được chữ rõ từ ảnh. Bạn có thể nhấn nút bên dưới để tự gõ/sửa chữ và phân tích lại.';
      if (ocrMetaEl) {
        if (ocrMeta?.fromEdit) {
          ocrMetaEl.textContent = 'Văn bản đã được bạn chỉnh sửa để phân tích lại.';
        } else if (ocrMeta?.visionFallbackUsed) {
          ocrMetaEl.textContent = `AI Vision + Local OCR · Độ rõ OCR cục bộ ${
            ocrMeta?.confidence || 0
          }%${ocrMeta?.darkModeInverted ? ' · Tự động đảo nền tối' : ''}`;
        } else if (ocrMeta?.fromCache) {
          ocrMetaEl.textContent = 'Lấy từ bộ nhớ OCR đã xử lý trước đó.';
        } else {
          ocrMetaEl.textContent = `Local OCR (vie+eng) · Độ rõ chữ ${ocrMeta?.confidence || 0}% · ${
            ocrMeta?.durationMs || 0
          }ms${ocrMeta?.darkModeInverted ? ' · Tự động đảo nền tối' : ''}`;
        }
      }
      ocrBlock.hidden = false;
    } else if (ocrBlock) {
      ocrBlock.hidden = true;
    }

    firstAidEl.textContent = analysis.psychological_first_aid;

    if (analysis.evidence_excerpt) {
      excerptEl.textContent = `"${analysis.evidence_excerpt}"`;
      excerptBlock.hidden = false;
    } else {
      excerptBlock.hidden = true;
    }

    signalsEl.textContent = analysis.detected_signals;

    if (analysis.legal_psych_impact) {
      legalEl.textContent = analysis.legal_psych_impact;
      legalBlock.hidden = false;
    } else {
      legalBlock.hidden = true;
    }

    stepsEl.textContent = '';
    for (const step of analysis.actionable_steps || []) {
      const li = document.createElement('li');
      li.textContent = step;
      stepsEl.appendChild(li);
    }

    const tokenId = payload.tokenId || report?.tokenId;
    const caseCode = report?.caseCode || payload.caseCode || '';
    const caseMetaEl = document.getElementById('receipt-case-meta');
    const warningEl = document.getElementById('receipt-one-time-warning');

    if (tokenId) {
      state.lastCreatedToken = tokenId;
      receiptCodeEl.textContent = tokenId;
      if (warningEl && payload.oneTimeWarning) {
        warningEl.textContent = payload.oneTimeWarning;
      }
      if (caseMetaEl) {
        if (caseCode) {
          caseMetaEl.textContent = `Mã hồ sơ Tổ Tư vấn theo dõi: ${caseCode}${
            report?.hasPin ? ' · Đã bật bảo vệ mã PIN' : ''
          }`;
          caseMetaEl.hidden = false;
        } else {
          caseMetaEl.hidden = true;
        }
      }
      const qrCanvas = document.getElementById('receipt-qr-canvas');
      if (qrCanvas && window.SafeSchoolQR && typeof window.SafeSchoolQR.drawQrToCanvas === 'function') {
        try {
          window.SafeSchoolQR.drawQrToCanvas(qrCanvas, tokenId, {
            size: 144,
            margin: 3,
            fg: '#0F172A',
            bg: '#FFFFFF',
          });
        } catch {
          // Ignore QR render errors
        }
      }
      receiptEl.hidden = false;
    } else {
      receiptEl.hidden = true;
    }

    emptyEl.hidden = true;
    contentEl.hidden = false;
  }

  function downloadTicketReceiptTxt(code, riskLevel, caseCode = '') {
    if (!code) return;
    const riskLabel = (C.RISK_META[riskLevel] && C.RISK_META[riskLevel].label) || 'Đang theo dõi';
    const content = [
      'SAFESCHOOL AI — LÁ CHẮN SỐ HỌC ĐƯỜNG',
      'PHIẾU MÃ TRA CỨU ẨN DANH (CHỈ HIỂN THỊ DUY NHẤT 1 LẦN)',
      '------------------------------------------------------------',
      `Token ID bí mật: ${code}`,
      caseCode ? `Mã hồ sơ nội bộ: ${caseCode}` : null,
      `Phân loại rủi ro: ${riskLabel}`,
      `Thời gian tạo: ${C.formatDateTime(new Date().toISOString())}`,
      '',
      'LƯU Ý BẢO MẬT:',
      '- Hệ thống không lưu Token ID gốc trên máy chủ hoặc trình duyệt.',
      '- Tuyệt đối không chia sẻ Token ID (và mã PIN nếu có) cho người lạ.',
      '- Dùng Token ID tại mục "Tra cứu & Chat 2 chiều" để nhắn tin cùng Tổ Tư vấn.',
      '',
      'Đường dây nóng khẩn cấp 24/7: Tổng đài 111 | Ngày Mai 096 306 1414 | Công an 113',
    ]
      .filter((line) => line !== null)
      .join('\r\n');

    const blob = new Blob([`\uFEFF${content}`], { type: 'text/plain;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `SafeSchool-${code}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    C.showToast(`Đã tải file SafeSchool-${code}.txt.`, 'success');
  }

  function downloadTicketReceiptCard(code, riskLevel) {
    if (!code) return;
    const canvas = document.createElement('canvas');
    canvas.width = 960;
    canvas.height = 540;
    const ctx = canvas.getContext('2d');

    const grad = ctx.createLinearGradient(0, 0, 960, 540);
    grad.addColorStop(0, '#042F2E');
    grad.addColorStop(0.52, '#0F172A');
    grad.addColorStop(1, '#082F49');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 960, 540);

    ctx.strokeStyle = 'rgba(45, 212, 191, 0.55)';
    ctx.lineWidth = 4;
    ctx.strokeRect(24, 24, 912, 492);

    ctx.fillStyle = '#2DD4BF';
    ctx.font = 'bold 24px "Be Vietnam Pro", Arial, sans-serif';
    ctx.fillText('SAFESCHOOL AI — LÁ CHẮN SỐ HỌC ĐƯỜNG', 56, 82);

    ctx.fillStyle = '#CBD5E1';
    ctx.font = '500 17px "Be Vietnam Pro", Arial, sans-serif';
    ctx.fillText('Thẻ Mã Tra Cứu Ẩn Danh (Zero-Knowledge · Chỉ hiển thị 1 lần)', 56, 114);

    ctx.fillStyle = 'rgba(15, 118, 110, 0.25)';
    ctx.fillRect(56, 152, 624, 154);
    ctx.strokeStyle = '#2DD4BF';
    ctx.lineWidth = 2;
    ctx.strokeRect(56, 152, 624, 154);

    ctx.fillStyle = '#99F6E4';
    ctx.font = '600 16px "Be Vietnam Pro", Arial, sans-serif';
    ctx.fillText('TOKEN ID BÍ MẬT (KHÔNG LƯU TRÊN MÁY CHỦ):', 80, 194);

    ctx.fillStyle = '#FFFFFF';
    ctx.font = code.length > 28 ? 'bold 23px "JetBrains Mono", monospace' : 'bold 27px "JetBrains Mono", monospace';
    ctx.fillText(code, 80, 254);

    if (window.SafeSchoolQR && typeof window.SafeSchoolQR.drawQrToCanvas === 'function') {
      try {
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(704, 152, 200, 200);
        window.SafeSchoolQR.drawQrToCanvas(ctx, code, {
          x: 704,
          y: 152,
          size: 200,
          margin: 3,
          fg: '#0F172A',
          bg: '#FFFFFF',
        });
        ctx.fillStyle = '#99F6E4';
        ctx.font = '600 14px "Be Vietnam Pro", Arial, sans-serif';
        ctx.fillText('Quét QR để lưu Token ID', 722, 376);
      } catch {
        // Fallback without QR
      }
    }

    const riskLabel = (C.RISK_META[riskLevel] && C.RISK_META[riskLevel].label) || 'Đang theo dõi';
    ctx.fillStyle = '#E2E8F0';
    ctx.font = '600 19px "Be Vietnam Pro", Arial, sans-serif';
    ctx.fillText(`Phân loại: ${riskLabel}`, 56, 360);
    ctx.fillText(`Thời gian: ${C.formatDateTime(new Date().toISOString())}`, 56, 396);

    ctx.fillStyle = '#FCD34D';
    ctx.font = '600 15px "Be Vietnam Pro", Arial, sans-serif';
    ctx.fillText('Cất giữ cẩn thận: Mã này chỉ hiển thị DUY NHẤT 1 LẦN và không thể khôi phục nếu mất.', 56, 444);

    ctx.fillStyle = '#94A3B8';
    ctx.font = '500 15px "Be Vietnam Pro", Arial, sans-serif';
    ctx.fillText(
      'Team Victer - DNT (Nguyễn Tiến Đức) · Trường THPT Tôn Đức Thắng, xã Tà Lài, Thành phố Đồng Nai',
      56,
      484
    );

    const dataUrl = canvas.toDataURL('image/png');
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = `SafeSchool-${code}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    C.showToast(`Đã tải ảnh thẻ mã QR ${code}.png về máy.`, 'success');
  }

  function initReportSubmitter() {
    const form = document.getElementById('report-submit-form');
    const textInput = document.getElementById('report-text');
    const noteInput = document.getElementById('student-note');
    const pinInput = document.getElementById('report-pin');
    const togglePinBtn = document.getElementById('btn-toggle-report-pin');
    const submitBtn = document.getElementById('btn-analyze-submit');
    const resetBtn = document.getElementById('btn-analyze-reset');
    const loadingEl = document.getElementById('analyze-loading');
    const errorEl = document.getElementById('analyze-error');
    const elapsedBadge = document.getElementById('analyze-elapsed-badge');
    const instantBanner = document.getElementById('instant-first-aid-banner');
    const instantTitle = document.getElementById('instant-fa-title');
    const instantBody = document.getElementById('instant-fa-body');

    togglePinBtn?.addEventListener('click', () => {
      if (pinInput) pinInput.type = pinInput.type === 'password' ? 'text' : 'password';
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      C.setInlineAlert(errorEl, '');

      const text = textInput.value.trim();
      const studentNote = noteInput.value.trim();
      const pin = pinInput ? pinInput.value.trim() : '';
      const imageDataUrl = state.currentImageDataUrl;
      const gradeLevel =
        form.querySelector('input[name="grade_level"]:checked')?.value || 'ANONYMOUS';
      const hpWebsite = form.querySelector('input[name="hp_website"]')?.value || '';

      if (!text && !studentNote && !imageDataUrl) {
        C.setInlineAlert(
          errorEl,
          'Vui lòng nhập nội dung sự việc hoặc tải lên ảnh chụp màn hình bằng chứng.'
        );
        textInput.focus();
        return;
      }

      if (pin && !/^\d{4,6}$/.test(pin)) {
        C.setInlineAlert(
          errorEl,
          'Mã PIN bảo vệ phải gồm 4 đến 6 chữ số (hoặc để trống nếu không sử dụng PIN).'
        );
        pinInput?.focus();
        return;
      }

      if (state.analyzeAbortController) {
        state.analyzeAbortController.abort();
      }
      const abortCtrl = new AbortController();
      state.analyzeAbortController = abortCtrl;
      stopBreathingGuide(true);

      // 0ms Instant First-Aid ngay lập tức trong lúc chờ OCR + AI
      const instant = C.computeInstantFirstAidClient(`${text}\n${studentNote}`);
      if (instantBanner && instantTitle && instantBody) {
        instantTitle.textContent = instant.headline;
        instantBody.textContent = instant.message;
        instantBanner.classList.toggle('is-urgent', instant.isUrgent);
        instantBanner.hidden = false;
      }

      document.getElementById('analysis-result-content').hidden = true;
      document.getElementById('analysis-empty-state').hidden = false;
      document.getElementById('ticket-receipt').hidden = true;
      document.getElementById('result-ocr-block').hidden = true;
      document.getElementById('result-dedup-chip').hidden = true;
      document.getElementById('result-latency-chip').hidden = true;
      document.getElementById('result-evidence-excerpt-block').hidden = true;
      document.getElementById('result-legal-impact-block').hidden = true;

      submitBtn.disabled = true;
      loadingEl.hidden = false;
      updateAnalyzeStage('optimize', 'Đang kiểm tra chất lượng ảnh, lọc spam & chống trùng lặp...', 16);

      const startedAt = performance.now();
      if (elapsedBadge) elapsedBadge.textContent = '0.0s';
      const elapsedInterval = window.setInterval(() => {
        if (elapsedBadge) {
          elapsedBadge.textContent = `${((performance.now() - startedAt) / 1000).toFixed(1)}s`;
        }
      }, 100);

      let finalPayload = null;
      let streamErrorMsg = null;
      let streamErrorCode = '';
      let streamErrorOffTopic = false;

      try {
        await C.streamSseRequest(
          '/api/reports/stream',
          {
            grade_level: gradeLevel,
            text,
            student_note: studentNote,
            imageDataUrl,
            ...(pin ? { pin } : {}),
            hp_website: hpWebsite,
          },
          (eventName, payload) => {
            if (eventName === 'stage' && payload) {
              updateAnalyzeStage(payload.step, payload.label, payload.percent);
            } else if (eventName === 'partial' && payload && payload.fields) {
              renderPartialAnalysis(payload.fields);
            } else if (eventName === 'done' && payload && payload.analysis) {
              finalPayload = payload;
            } else if (eventName === 'error' && payload) {
              streamErrorMsg = payload.error || 'Không thể hoàn tất phân tích báo cáo.';
              streamErrorCode = payload.code || '';
              streamErrorOffTopic = Boolean(payload.is_off_topic || payload.suspected_injection);
            }
          },
          abortCtrl.signal
        );

        if (streamErrorMsg) {
          const sseErr = new Error(streamErrorMsg);
          sseErr.code = streamErrorCode || 'STREAM_ERROR';
          sseErr.isOffTopic = streamErrorOffTopic;
          throw sseErr;
        }
        if (!finalPayload || !finalPayload.analysis) {
          throw new Error('Luồng xử lý kết thúc nhưng chưa nhận đủ kết quả.');
        }

        updateAnalyzeStage('done', 'Hoàn tất phân tích & đã cấp Mã Tra Cứu Ẩn Danh', 100);
        state.lastCreatedPin = pin;
        renderReportOutcome(finalPayload);

        if (window.innerWidth < 960) {
          document.getElementById('analysis-result-panel')?.scrollIntoView({
            behavior: 'smooth',
            block: 'start',
          });
        }

        const tokenId = finalPayload.tokenId || finalPayload.report?.tokenId;
        if (tokenId) {
          C.showToast(`Đã tiếp nhận ẩn danh! Hãy lưu lại Token ID: ${tokenId}`, 'success');
        }
        C.announceSR(
          `Đã hoàn tất. ${C.RISK_META[finalPayload.analysis.risk_level]?.label || ''}.`
        );
      } catch (err) {
        if (err.name !== 'AbortError') {
          if (
            instantBanner &&
            (err.code === 'BOT_DETECTED' ||
              err.code === 'PROMPT_INJECTION_BLOCKED' ||
              err.isOffTopic)
          ) {
            instantBanner.hidden = true;
          }
          C.setInlineAlert(errorEl, err.message);
        }
      } finally {
        window.clearInterval(elapsedInterval);
        if (state.analyzeAbortController === abortCtrl) {
          state.analyzeAbortController = null;
          submitBtn.disabled = false;
          loadingEl.hidden = true;
        }
      }
    });

    resetBtn.addEventListener('click', () => {
      if (state.analyzeAbortController) {
        state.analyzeAbortController.abort();
        state.analyzeAbortController = null;
      }
      stopBreathingGuide(true);
      textInput.value = '';
      noteInput.value = '';
      if (pinInput) pinInput.value = '';
      clearAttachedImage();
      C.setInlineAlert(errorEl, '');
      state.lastAnalysis = null;
      state.lastReport = null;
      state.lastCreatedToken = null;
      state.lastCreatedPin = '';
      if (instantBanner) instantBanner.hidden = true;
      document.getElementById('analysis-empty-state').hidden = false;
      document.getElementById('analysis-result-content').hidden = true;
      document.getElementById('ticket-receipt').hidden = true;
    });

    document.getElementById('btn-copy-code').addEventListener('click', async () => {
      const code = document.getElementById('receipt-code').textContent.trim();
      if (!code) return;
      try {
        await navigator.clipboard.writeText(code);
        C.showToast(`Đã sao chép Token ID ${code}`, 'success');
      } catch {
        C.showToast(`Mã của bạn là ${code} — hãy lưu lại cẩn thận.`, 'default');
      }
    });

    document.getElementById('btn-download-txt')?.addEventListener('click', () => {
      const code = document.getElementById('receipt-code').textContent.trim();
      downloadTicketReceiptTxt(code, state.lastAnalysis?.risk_level, state.lastReport?.caseCode || '');
    });

    document.getElementById('btn-download-receipt')?.addEventListener('click', () => {
      const code = document.getElementById('receipt-code').textContent.trim();
      downloadTicketReceiptCard(code, state.lastAnalysis?.risk_level);
    });

    const toggleOcrEditBtn = document.getElementById('btn-toggle-ocr-edit');
    const ocrEditWrap = document.getElementById('ocr-quick-edit-wrap');
    const ocrEditInput = document.getElementById('ocr-quick-edit-input');
    const reanalyzeOcrBtn = document.getElementById('btn-reanalyze-edited-ocr');

    toggleOcrEditBtn?.addEventListener('click', () => {
      if (!ocrEditWrap) return;
      ocrEditWrap.hidden = !ocrEditWrap.hidden;
      if (!ocrEditWrap.hidden) {
        ocrEditInput?.focus();
      }
    });

    reanalyzeOcrBtn?.addEventListener('click', async () => {
      const OCR_EDIT_MARKER = '[Nội dung ảnh đã chỉnh sửa]:';
      const stripEditedMarker = (value) =>
        String(value || '')
          .replace(/\[Nội dung ảnh đã chỉnh sửa\]:[\s\S]*$/u, '')
          .trim();

      const editedText = ocrEditInput ? ocrEditInput.value.trim() : '';
      if (!editedText) {
        const emptyMsg = 'Vui lòng nhập nội dung chữ từ ảnh để phân tích lại.';
        C.setInlineAlert(errorEl, emptyMsg);
        C.showToast(emptyMsg, 'error');
        return;
      }
      const reportTextEl = document.getElementById('report-text');
      const studentNoteEl = document.getElementById('student-note');
      const rawReportText = stripEditedMarker(reportTextEl?.value);
      const rawNote = stripEditedMarker(studentNoteEl?.value);
      const combinedForPreview = [rawReportText, rawNote, editedText].filter(Boolean).join('\n\n');

      if (combinedForPreview.length > 6000) {
        const tooLongMsg =
          'Tổng nội dung để phân tích lại vượt quá giới hạn 6.000 ký tự. Vui lòng rút gọn bớt văn bản.';
        C.setInlineAlert(errorEl, tooLongMsg);
        C.showToast(tooLongMsg, 'error');
        return;
      }

      C.setInlineAlert(errorEl, '');
      reanalyzeOcrBtn.disabled = true;
      loadingEl.hidden = false;
      updateAnalyzeStage('scanning', 'Đang phân tích lại theo văn bản bạn vừa chỉnh sửa...', 58);

      let reanalyzedPayload = null;
      let errMsg = null;
      try {
        await C.streamSseRequest(
          '/api/analyze/stream',
          { text: combinedForPreview },
          (eventName, payload) => {
            if (eventName === 'stage' && payload) {
              updateAnalyzeStage(payload.step, payload.label, payload.percent);
            } else if (eventName === 'partial' && payload?.fields) {
              renderPartialAnalysis(payload.fields);
            } else if (eventName === 'done' && payload?.analysis) {
              reanalyzedPayload = payload;
            } else if (eventName === 'error' && payload) {
              errMsg = payload.error || 'Không thể phân tích lại lúc này.';
            }
          }
        );
        if (errMsg) throw new Error(errMsg);
        if (reanalyzedPayload?.analysis) {
          const editedBlock = `${OCR_EDIT_MARKER} ${editedText}`;
          const candidateNote = [rawNote, editedBlock].filter(Boolean).join('\n\n');
          const candidateReportText = [rawReportText, editedBlock].filter(Boolean).join('\n\n');
          let copiedTargetLabel = '';

          if (studentNoteEl && candidateNote.length <= 2000) {
            studentNoteEl.value = candidateNote;
            if (reportTextEl && reportTextEl.value !== rawReportText) {
              reportTextEl.value = rawReportText;
            }
            copiedTargetLabel = 'Ghi chú';
          } else if (reportTextEl && candidateReportText.length <= 6000) {
            if (studentNoteEl) studentNoteEl.value = rawNote;
            reportTextEl.value = candidateReportText;
            copiedTargetLabel = 'Nội dung báo cáo';
          } else {
            if (studentNoteEl) studentNoteEl.value = rawNote;
            if (reportTextEl) reportTextEl.value = rawReportText;
          }

          reanalyzedPayload.ocrText = editedText;
          reanalyzedPayload.ocrMeta = { fromEdit: true };
          reanalyzedPayload.report = state.lastReport;
          reanalyzedPayload.tokenId = state.lastCreatedToken;
          renderReportOutcome(reanalyzedPayload);
          const msg = state.lastCreatedToken
            ? copiedTargetLabel
              ? `Đã phân tích lại bản xem trước & chép chữ đã sửa vào ${copiedTargetLabel}. Nếu cần gửi hồ sơ mới theo nội dung này, hãy bấm "Gửi báo cáo ẩn danh & Sơ cứu ngay".`
              : 'Đã cập nhật bản xem trước theo văn bản vừa sửa. Hãy rút gọn bớt nội dung trước khi bấm "Gửi báo cáo ẩn danh & Sơ cứu ngay".'
            : 'Đã cập nhật phân tích theo văn bản OCR bạn vừa chỉnh.';
          C.showToast(msg, 'success');
        }
      } catch (err) {
        C.setInlineAlert(errorEl, err.message);
        C.showToast(err.message, 'error');
      } finally {
        reanalyzeOcrBtn.disabled = false;
        loadingEl.hidden = true;
      }
    });

    document.getElementById('btn-goto-tracker').addEventListener('click', () => {
      const code = document.getElementById('receipt-code').textContent.trim();
      const pin = state.lastCreatedPin || '';
      switchStudentTab('tracker');
      document.getElementById('lookup-code').value = code;
      const lookupPinEl = document.getElementById('lookup-pin');
      if (lookupPinEl) lookupPinEl.value = pin;
      loadTrackerTicket(code, { pinOverride: pin });
    });
  }

  // ==================== TRACKER & 2-WAY ANONYMOUS CHAT ====================
  async function loadTrackerTicket(
    rawCode,
    { silent = false, keepActiveOnError = false, pinOverride = null } = {}
  ) {
    if (silent && (state.trackerPendingExplicit > 0 || state.trackerSendingMessage)) {
      return false;
    }

    const code = normalizeClientToken(rawCode);
    const pinInputEl = document.getElementById('lookup-pin');
    const pin =
      pinOverride !== null
        ? String(pinOverride || '').trim()
        : pinInputEl
          ? pinInputEl.value.trim()
          : state.activeTrackerPin || '';
    const errorEl = document.getElementById('lookup-error');
    const emptyEl = document.getElementById('tracker-empty-state');
    const detailEl = document.getElementById('tracker-detail');

    if (!silent) {
      C.setInlineAlert(errorEl, '');
    }
    if (!code) {
      if (silent) return false;
      state.trackerRequestSeq += 1;
      state.activeTrackerCode = null;
      state.activeTrackerPin = '';
      state.lastTrackerMessagesSig = '';
      C.setInlineAlert(
        errorEl,
        'Vui lòng nhập đúng định dạng Token ID (ví dụ: SS-7K9M-2P4X-8Q3W-5V6R-9N2B).'
      );
      emptyEl.hidden = false;
      detailEl.hidden = true;
      return false;
    }
    if (pin && !/^\d{4,6}$/.test(pin)) {
      if (silent) return false;
      C.setInlineAlert(errorEl, 'Mã PIN phải gồm 4 đến 6 chữ số.');
      return false;
    }

    const reqSeq = ++state.trackerRequestSeq;
    if (!silent) {
      state.trackerPendingExplicit += 1;
    }

    try {
      const data = await C.apiFetch('/api/student/lookup', {
        method: 'POST',
        body: JSON.stringify({
          tokenId: code,
          ...(pin ? { pin } : {}),
        }),
      });
      if (reqSeq !== state.trackerRequestSeq) return false;
      if (silent && state.activeTrackerCode !== code) return false;

      const report = data.report || data.ticket;
      const messages = data.messages || [];
      state.activeTrackerCode = code;
      state.activeTrackerPin = pin;
      C.setInlineAlert(errorEl, '');

      const displayCode = report.caseCode || 'Hồ sơ ẩn danh';
      document.getElementById('tracker-ticket-code').textContent = displayCode;

      const statusMeta = C.STATUS_META[report.status] || C.STATUS_META.NEW;
      const statusBadge = document.getElementById('tracker-status-badge');
      statusBadge.className = `status-pill ${statusMeta.cls}`;
      statusBadge.textContent = statusMeta.label;
      state.activeTrackerStatus = report.status || 'NEW';

      const riskMeta = C.RISK_META[report.riskLevel] || C.RISK_META[1];
      const riskBadge = document.getElementById('tracker-risk-badge');
      riskBadge.className = `risk-pill ${riskMeta.cls}`;
      riskBadge.textContent = riskMeta.shortLabel;

      document.getElementById('tracker-category').textContent = report.category;
      document.getElementById('tracker-meta').textContent = `${
        C.GRADE_META[report.gradeLevel] || 'Ẩn danh'
      } · Gửi lúc ${C.formatDateTime(report.createdAt)}`;

      document.getElementById('tracker-reported-text').textContent =
        report.textContent ||
        (report.evidenceImage
          ? '(Học sinh chỉ đính kèm ảnh chụp màn hình)'
          : report.studentNote || '(Học sinh chỉ gửi lời nhắn ẩn danh bên dưới)');
      document.getElementById('tracker-first-aid').textContent = report.psychologicalFirstAid;

      const ocrWrap = document.getElementById('tracker-ocr-wrap');
      const ocrPre = document.getElementById('tracker-ocr-text');
      if (ocrWrap && ocrPre && report.ocrText) {
        ocrPre.textContent = report.ocrText;
        ocrWrap.hidden = false;
      } else if (ocrWrap) {
        ocrWrap.hidden = true;
      }

      const evWrap = document.getElementById('tracker-evidence-wrap');
      const evImg = document.getElementById('tracker-evidence-img');
      if (report.evidenceImage) {
        if (evImg.getAttribute('src') !== report.evidenceImage) {
          evImg.src = report.evidenceImage;
        }
        evWrap.hidden = false;
      } else {
        if (evImg.getAttribute('src')) evImg.removeAttribute('src');
        evWrap.hidden = true;
      }

      const resolvedBanner = document.getElementById('tracker-resolved-banner');
      const reopenFormEl = document.getElementById('student-reopen-form');
      if (resolvedBanner) {
        const isResolved = report.status === 'RESOLVED';
        resolvedBanner.hidden = !isResolved;
        if (!isResolved && reopenFormEl) reopenFormEl.hidden = true;
      }

      const lockedAlert = document.getElementById('tracker-chat-locked-alert');
      const replyInputEl = document.getElementById('student-reply-input');
      const replyBtnEl = document.getElementById('btn-student-reply');
      const isLocked = Boolean(report.isChatLocked);
      if (lockedAlert) lockedAlert.hidden = !isLocked;
      if (replyInputEl) replyInputEl.disabled = isLocked;
      if (replyBtnEl) replyBtnEl.disabled = isLocked;

      emptyEl.hidden = true;
      detailEl.hidden = false;

      const msgListEl = document.getElementById('student-messages-list');
      const nextMsgSig = C.buildMessagesSignature(report.caseCode || code, messages);
      if (nextMsgSig !== state.lastTrackerMessagesSig) {
        state.lastTrackerMessagesSig = nextMsgSig;
        C.renderMessagesThread(msgListEl, messages, 'STUDENT');
      }

      return true;
    } catch (err) {
      if (reqSeq !== state.trackerRequestSeq) return false;
      if (silent) return false;
      if (keepActiveOnError && err.status !== 400 && err.status !== 401 && err.status !== 403 && err.status !== 404) {
        C.showToast(err.message, 'error');
        return false;
      }
      state.activeTrackerCode = null;
      state.activeTrackerPin = '';
      state.lastTrackerMessagesSig = '';
      C.setInlineAlert(errorEl, err.message);
      emptyEl.hidden = false;
      detailEl.hidden = true;
      return false;
    } finally {
      if (!silent) {
        state.trackerPendingExplicit = Math.max(0, state.trackerPendingExplicit - 1);
      }
    }
  }

  function startTrackerPolling() {
    if (state.trackerPollTimerId) return;
    state.trackerPollTimerId = window.setInterval(() => {
      if (state.studentTab === 'tracker' && state.activeTrackerCode && !document.hidden) {
        loadTrackerTicket(state.activeTrackerCode, {
          silent: true,
          pinOverride: state.activeTrackerPin,
        });
      }
    }, 12000);
  }

  function initTracker() {
    const lookupForm = document.getElementById('lookup-form');
    const lookupInput = document.getElementById('lookup-code');
    const lookupPinInput = document.getElementById('lookup-pin');
    const toggleLookupPinBtn = document.getElementById('btn-toggle-lookup-pin');
    const replyForm = document.getElementById('student-reply-form');
    const replyInput = document.getElementById('student-reply-input');
    const replyBtn = document.getElementById('btn-student-reply');
    const askAiCheck = document.getElementById('student-ask-ai-check');

    toggleLookupPinBtn?.addEventListener('click', () => {
      if (lookupPinInput) {
        lookupPinInput.type = lookupPinInput.type === 'password' ? 'text' : 'password';
      }
    });

    C.attachImeSafeEnter(replyInput, replyForm);

    lookupForm.addEventListener('submit', (e) => {
      e.preventDefault();
      loadTrackerTicket(lookupInput.value, {
        pinOverride: lookupPinInput ? lookupPinInput.value.trim() : '',
      });
    });

    document.getElementById('btn-refresh-tracker').addEventListener('click', async () => {
      if (state.activeTrackerCode) {
        const ok = await loadTrackerTicket(state.activeTrackerCode, {
          keepActiveOnError: true,
          pinOverride: state.activeTrackerPin,
        });
        if (ok) {
          C.showToast('Đã cập nhật trạng thái và tin nhắn mới nhất.', 'default');
        }
      }
    });

    document.getElementById('btn-tracker-view-image').addEventListener('click', () => {
      C.openLightbox(document.getElementById('tracker-evidence-img').src);
    });

    replyForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.activeTrackerCode) return;
      const content = replyInput.value.trim();
      if (!content) return;

      const askAi = Boolean(askAiCheck?.checked);
      replyBtn.disabled = true;
      state.trackerSendingMessage = true;

      // Optimistic 0s student + instant AI feedback preview
      const listEl = document.getElementById('student-messages-list');
      const tempStudentBubble = document.createElement('div');
      tempStudentBubble.className = 'msg-bubble is-student';
      tempStudentBubble.textContent = content;
      listEl.appendChild(tempStudentBubble);

      let tempAiBubble = null;
      if (askAi) {
        const instant = C.computeInstantFirstAidClient(content);
        tempAiBubble = document.createElement('div');
        tempAiBubble.className = 'msg-bubble is-ai';
        tempAiBubble.textContent = instant.message;
        listEl.appendChild(tempAiBubble);
      }
      listEl.scrollTop = listEl.scrollHeight;

      try {
        await C.apiFetch('/api/student/messages', {
          method: 'POST',
          body: JSON.stringify({
            tokenId: state.activeTrackerCode,
            ...(state.activeTrackerPin ? { pin: state.activeTrackerPin } : {}),
            content,
            askAi,
          }),
        });
        replyInput.value = '';
        await loadTrackerTicket(state.activeTrackerCode, {
          pinOverride: state.activeTrackerPin,
        });
      } catch (err) {
        tempStudentBubble.remove();
        if (tempAiBubble) tempAiBubble.remove();
        C.showToast(err.message, 'error');
      } finally {
        state.trackerSendingMessage = false;
        replyBtn.disabled = false;
        replyInput.focus();
      }
    });

    function clearStudentTrackerSession(noticeMessage) {
      state.activeTrackerCode = null;
      state.activeTrackerPin = '';
      state.activeTrackerStatus = 'NEW';
      state.lastTrackerMessagesSig = '';
      try {
        sessionStorage.removeItem('safeschool_last_token');
      } catch {
        // Ignore storage errors
      }
      if (lookupInput) lookupInput.value = '';
      if (lookupPinInput) lookupPinInput.value = '';
      const msgList = document.getElementById('student-messages-list');
      if (msgList) msgList.textContent = '';
      const resolvedBanner = document.getElementById('tracker-resolved-banner');
      if (resolvedBanner) resolvedBanner.hidden = true;
      const detailEl = document.getElementById('tracker-detail');
      const emptyEl = document.getElementById('tracker-empty-state');
      const errEl = document.getElementById('lookup-error');
      if (detailEl) detailEl.hidden = true;
      if (emptyEl) emptyEl.hidden = false;
      if (errEl && noticeMessage) {
        C.setInlineAlert(errEl, '');
      }
      if (noticeMessage) {
        C.showToast(noticeMessage, 'success');
      }
    }

    // Reopen Case ("Mình vẫn cần hỗ trợ thêm")
    const reopenBoxBtn = document.getElementById('btn-open-reopen-box');
    const reopenForm = document.getElementById('student-reopen-form');
    const reopenInput = document.getElementById('student-reopen-input');
    const cancelReopenBtn = document.getElementById('btn-cancel-reopen');
    const submitReopenBtn = document.getElementById('btn-submit-reopen');

    reopenBoxBtn?.addEventListener('click', () => {
      if (reopenForm) {
        reopenForm.hidden = false;
        reopenInput?.focus();
      }
    });
    cancelReopenBtn?.addEventListener('click', () => {
      if (reopenForm) reopenForm.hidden = true;
    });

    reopenForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.activeTrackerCode) return;
      const content = reopenInput?.value.trim() || '';
      if (!content) {
        C.showToast('Vui lòng nhập nội dung bạn cần hỗ trợ thêm.', 'error');
        reopenInput?.focus();
        return;
      }
      if (submitReopenBtn) submitReopenBtn.disabled = true;
      try {
        await C.apiFetch('/api/student/reopen', {
          method: 'POST',
          body: JSON.stringify({
            tokenId: state.activeTrackerCode,
            ...(state.activeTrackerPin ? { pin: state.activeTrackerPin } : {}),
            content,
          }),
        });
        if (reopenInput) reopenInput.value = '';
        reopenForm.hidden = true;
        await loadTrackerTicket(state.activeTrackerCode, {
          pinOverride: state.activeTrackerPin,
        });
        C.showToast('Đã mở lại hồ sơ và gửi tin nhắn tới Tổ Tư vấn.', 'success');
      } catch (err) {
        C.showToast(err.message, 'error');
      } finally {
        if (submitReopenBtn) submitReopenBtn.disabled = false;
      }
    });

    // Feedback Dialog ("Xác nhận đã ổn & Đánh giá Tổ tư vấn")
    const fbDialog = document.getElementById('student-feedback-dialog');
    const fbForm = document.getElementById('student-feedback-form');
    const fbStars = document.querySelectorAll('#fb-overall-stars .star-btn');
    const fbOverallLabel = document.getElementById('fb-overall-label');
    const fbErr = document.getElementById('fb-error');
    const fbSubmitBtn = document.getElementById('btn-fb-submit');

    function setFeedbackStars(score) {
      state.selectedFeedbackRating = Math.max(1, Math.min(5, Number(score) || 5));
      for (const btn of fbStars) {
        const starVal = Number(btn.getAttribute('data-star') || 0);
        btn.classList.toggle('is-selected', starVal <= state.selectedFeedbackRating);
      }
      if (fbOverallLabel) fbOverallLabel.textContent = `${state.selectedFeedbackRating}/5 sao`;
    }

    for (const btn of fbStars) {
      btn.addEventListener('click', () => {
        setFeedbackStars(btn.getAttribute('data-star'));
      });
    }

    document.getElementById('btn-open-feedback-dialog')?.addEventListener('click', () => {
      if (!state.activeTrackerCode) return;
      setFeedbackStars(5);
      const cmt = document.getElementById('fb-comment-input');
      if (cmt) cmt.value = '';
      C.setInlineAlert(fbErr, '');
      fbDialog?.showModal();
      C.refreshIcons();
    });

    fbForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.activeTrackerCode) return;
      C.setInlineAlert(fbErr, '');
      if (fbSubmitBtn) fbSubmitBtn.disabled = true;
      try {
        const speed = Number(document.getElementById('fb-speed-select')?.value || 5);
        const empathy = Number(document.getElementById('fb-empathy-select')?.value || 5);
        const helpfulness = Number(document.getElementById('fb-helpfulness-select')?.value || 5);
        const comment = document.getElementById('fb-comment-input')?.value.trim() || '';

        await C.apiFetch('/api/student/feedback', {
          method: 'POST',
          body: JSON.stringify({
            tokenId: state.activeTrackerCode,
            ...(state.activeTrackerPin ? { pin: state.activeTrackerPin } : {}),
            rating: state.selectedFeedbackRating,
            criteria: { speed, empathy, helpfulness },
            comment,
          }),
        });
        fbDialog?.close();
        clearStudentTrackerSession(
          'Đã gửi đánh giá ẩn danh! Đoạn chat và mã tra cứu đã được xóa khỏi cổng công khai.'
        );
      } catch (err) {
        C.setInlineAlert(fbErr, err.message);
      } finally {
        if (fbSubmitBtn) fbSubmitBtn.disabled = false;
      }
    });

    // Student 2-step Delete ("Xóa báo cáo & Hủy mã tra cứu")
    const sdelDialog = document.getElementById('student-delete-dialog');
    const sdelForm = document.getElementById('student-delete-form');
    const sdelConfirmCheck = document.getElementById('sdel-confirm-check');
    const sdelReasonInput = document.getElementById('sdel-reason-input');
    const sdelErr = document.getElementById('sdel-error');
    const sdelSubmitBtn = document.getElementById('btn-sdel-submit');

    document.getElementById('btn-open-student-delete')?.addEventListener('click', () => {
      if (!state.activeTrackerCode) return;
      if (sdelConfirmCheck) sdelConfirmCheck.checked = false;
      if (sdelReasonInput) sdelReasonInput.value = '';
      C.setInlineAlert(sdelErr, '');
      sdelDialog?.showModal();
      C.refreshIcons();
    });

    sdelForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.activeTrackerCode) return;
      C.setInlineAlert(sdelErr, '');
      if (!sdelConfirmCheck?.checked) {
        C.setInlineAlert(sdelErr, 'Vui lòng đánh dấu xác nhận 2 bước trước khi xóa vĩnh viễn mã tra cứu.');
        return;
      }
      if (sdelSubmitBtn) sdelSubmitBtn.disabled = true;
      try {
        await C.apiFetch('/api/student/delete', {
          method: 'POST',
          body: JSON.stringify({
            tokenId: state.activeTrackerCode,
            ...(state.activeTrackerPin ? { pin: state.activeTrackerPin } : {}),
            confirm: true,
            reason: sdelReasonInput?.value.trim() || '',
          }),
        });
        sdelDialog?.close();
        clearStudentTrackerSession(
          'Báo cáo đã được xóa khỏi cổng tra cứu và mã tra cứu đã bị hủy vĩnh viễn.'
        );
      } catch (err) {
        C.setInlineAlert(sdelErr, err.message);
      } finally {
        if (sdelSubmitBtn) sdelSubmitBtn.disabled = false;
      }
    });
  }

  // ==================== 24/7 AI FIRST-AID ASSISTANT (0S INSTANT) ====================
  function appendChatBubble(role, text) {
    const emptyEl = document.getElementById('chat-empty-state');
    if (emptyEl) emptyEl.hidden = true;

    const list = document.getElementById('chat-messages');
    const bubble = document.createElement('div');
    bubble.className = `chat-bubble ${role === 'user' ? 'is-user' : 'is-assistant'}`;
    if (role === 'user') {
      bubble.textContent = text;
    } else if (text) {
      C.renderFormattedAssistantText(bubble, text);
    }
    list.appendChild(bubble);
    list.scrollTop = list.scrollHeight;
    return bubble;
  }

  async function sendChatMessage(messageText) {
    const errorEl = document.getElementById('chat-error');
    const sendBtn = document.getElementById('btn-chat-send');
    const input = document.getElementById('chat-input');
    const list = document.getElementById('chat-messages');
    const hpWebsite =
      document.querySelector('#chat-form input[name="hp_website"]')?.value || '';
    C.setInlineAlert(errorEl, '');

    const text = messageText.trim();
    if (!text) return;

    if (state.chatAbortController) {
      state.chatAbortController.abort();
    }
    const abortCtrl = new AbortController();
    state.chatAbortController = abortCtrl;

    appendChatBubble('user', text);
    input.value = '';
    sendBtn.disabled = true;

    // 0-Second Instant Empathy Response ngay tại thời điểm nhấn Gửi!
    const instantClient = C.computeInstantFirstAidClient(text);
    const assistantBubble = appendChatBubble('assistant', `**${instantClient.headline}**\n${instantClient.message}`);
    assistantBubble.classList.add('chat-streaming-cursor');

    let streamedReply = '';
    let finalPayload = null;
    let streamErrorMsg = null;
    let streamErrorCode = '';

    try {
      await C.streamSseRequest(
        '/api/chat/stream',
        {
          message: text,
          previousInteractionId: state.chatPreviousInteractionId,
          history: state.chatHistory,
          hp_website: hpWebsite,
        },
        (eventName, payload) => {
          if (eventName === 'instant' && payload && payload.reply && !streamedReply) {
            C.renderFormattedAssistantText(assistantBubble, payload.reply);
            list.scrollTop = list.scrollHeight;
          } else if (eventName === 'delta' && payload && typeof payload.text === 'string') {
            streamedReply += payload.text;
            C.renderFormattedAssistantText(assistantBubble, streamedReply);
            list.scrollTop = list.scrollHeight;
          } else if (eventName === 'done' && payload) {
            finalPayload = payload;
          } else if (eventName === 'error' && payload) {
            streamErrorMsg = payload.error || 'Không thể gửi tin nhắn lúc này.';
            streamErrorCode = payload.code || '';
          }
        },
        abortCtrl.signal
      );

      if (streamErrorMsg) {
        const sseErr = new Error(streamErrorMsg);
        sseErr.code = streamErrorCode || 'STREAM_ERROR';
        throw sseErr;
      }

      const finalText = (finalPayload && finalPayload.reply) || streamedReply || instantClient.message;
      assistantBubble.classList.remove('chat-streaming-cursor');
      C.renderFormattedAssistantText(assistantBubble, finalText);
      list.scrollTop = list.scrollHeight;

      const isBlockedOrOffTopic = Boolean(
        finalPayload && (finalPayload.is_off_topic || finalPayload.blocked_by_firewall)
      );
      if (isBlockedOrOffTopic) {
        assistantBubble.classList.add('is-guard-refusal');
      } else {
        state.chatHistory.push({ role: 'user', text });
        state.chatHistory.push({ role: 'assistant', text: finalText });
        if (state.chatHistory.length > 16) {
          state.chatHistory = state.chatHistory.slice(-16);
        }
        if (finalPayload && finalPayload.interactionId) {
          state.chatPreviousInteractionId = finalPayload.interactionId;
        }
      }
    } catch (err) {
      assistantBubble.classList.remove('chat-streaming-cursor');
      if (err.name !== 'AbortError') {
        if (!streamedReply && !finalPayload) {
          assistantBubble.remove();
        }
        C.setInlineAlert(errorEl, err.message);
      }
    } finally {
      if (state.chatAbortController === abortCtrl) {
        state.chatAbortController = null;
        sendBtn.disabled = false;
        input.focus();
      }
    }
  }

  function initChat() {
    const form = document.getElementById('chat-form');
    const input = document.getElementById('chat-input');
    const resetBtn = document.getElementById('btn-chat-reset');
    const messagesBox = document.getElementById('chat-messages');

    C.attachImeSafeEnter(input, form);

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      sendChatMessage(input.value);
    });

    for (const chip of document.querySelectorAll('.prompt-chip')) {
      chip.addEventListener('click', () => {
        const prompt = chip.getAttribute('data-prompt') || chip.textContent;
        sendChatMessage(prompt);
      });
    }

    resetBtn.addEventListener('click', () => {
      if (state.chatAbortController) {
        state.chatAbortController.abort();
        state.chatAbortController = null;
      }
      state.chatPreviousInteractionId = null;
      state.chatHistory = [];
      C.setInlineAlert(document.getElementById('chat-error'), '');
      for (const bubble of messagesBox.querySelectorAll('.chat-bubble')) {
        bubble.remove();
      }
      document.getElementById('chat-empty-state').hidden = false;
      C.showToast('Đã bắt đầu cuộc trò chuyện mới.', 'default');
    });
  }

  // ==================== SPOTLIGHT ONBOARDING TOUR (4 STEPS) ====================
  const TOUR_STEPS = [
    {
      targetId: 'tour-target-input-area',
      tab: 'analyzer',
      title: '1. Nhập sự việc & Ảnh bằng chứng',
      description:
        'Bạn chỉ cần dán đoạn chat/bình luận hoặc tải ảnh chụp màn hình. Máy chủ chạy Local OCR đọc chữ trực tiếp, tuyệt đối không lưu tên thật hay IP.',
      example: 'Hỗ trợ chọn ảnh từ điện thoại hoặc dán ảnh trực tiếp bằng Ctrl+V trên máy tính.',
    },
    {
      targetId: 'btn-analyze-submit',
      tab: 'analyzer',
      title: '2. Phân tích 3 Mức & Nhận Token ID',
      description:
        'Chỉ với 1 nút bấm, hệ thống lập tức sơ cứu tinh thần (0 giây), chấm rủi ro 3 cấp độ (Thấp - Trung bình - Khẩn cấp) và cấp Mã Tra Cứu ẩn danh.',
      example: 'Mức 3 (Khẩn cấp) sẽ phát Báo động đỏ trực tiếp tới Tổ Tư vấn để hỗ trợ ngay.',
    },
    {
      targetId: 'tab-tracker',
      mobileSelector: '.mobile-bottom-nav [data-tab="tracker"]',
      tab: 'analyzer',
      title: '3. Tra cứu & Nhắn tin 2 chiều bảo mật',
      description:
        'Dùng Token ID (SS-XXXX-...) và mã PIN (nếu đặt) để theo dõi tiến độ xử lý, nhận phản hồi từ Thầy/Cô Tổ Tư vấn và trò chuyện cùng Trợ lý AI.',
      example: 'Nhấn Sao chép, Tải (.TXT) hoặc Tải thẻ QR (.PNG) vì mã chỉ hiện 1 lần duy nhất.',
    },
    {
      targetId: 'tab-handbook',
      mobileSelector: '.mobile-bottom-nav [data-tab="handbook"]',
      tab: 'analyzer',
      title: '4. Trợ lý AI Sơ cứu Tâm lý 24/7',
      description:
        'Cần bình tâm ngay trong đêm? Trợ lý AI phản hồi ở 0 giây để trấn an, hướng dẫn thở 4-7-8, cách chặn tài khoản độc hại và lưu chứng cứ.',
      example: 'Trên điện thoại, bạn có thể dùng thanh menu dưới cùng để gọi nhanh Tổng đài 111.',
    },
  ];

  function buildCutoutClipPath(rect, pad, radius) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const l = Math.max(4, rect.left - pad);
    const t = Math.max(4, rect.top - pad);
    const r = Math.min(vw - 4, rect.right + pad);
    const b = Math.min(vh - 4, rect.bottom + pad);
    const rad = Math.max(0, Math.min(radius, (r - l) / 2, (b - t) / 2));

    const pts = [];
    const pushArc = (cx, cy, startDeg, endDeg, steps = 5) => {
      for (let i = 0; i <= steps; i += 1) {
        const angle = ((startDeg + ((endDeg - startDeg) * i) / steps) * Math.PI) / 180;
        pts.push(`${(cx + rad * Math.cos(angle)).toFixed(1)}px ${(cy + rad * Math.sin(angle)).toFixed(1)}px`);
      }
    };

    pts.push('0px 0px', `${vw}px 0px`, `${vw}px ${vh}px`, `0px ${vh}px`, '0px 0px');
    pushArc(l + rad, t + rad, 270, 180);
    pushArc(l + rad, b - rad, 180, 90);
    pushArc(r - rad, b - rad, 90, 0);
    pushArc(r - rad, t + rad, 0, -90);
    pts.push(`${(l + rad).toFixed(1)}px ${t.toFixed(1)}px`);

    return {
      clipPath: `polygon(evenodd, ${pts.join(', ')})`,
      box: { left: l, top: t, width: r - l, height: b - t, radius: rad },
    };
  }

  function initSpotlightTour() {
    const backdrop = document.getElementById('tour-backdrop');
    const ring = document.getElementById('tour-spotlight-ring');
    const tooltip = document.getElementById('tour-tooltip');
    const counterEl = document.getElementById('tour-step-counter');
    const titleEl = document.getElementById('tour-step-title');
    const descEl = document.getElementById('tour-step-desc');
    const exampleEl = document.getElementById('tour-step-example');
    const dotsEl = document.getElementById('tour-dots');
    const prevBtn = document.getElementById('btn-tour-prev');
    const nextBtn = document.getElementById('btn-tour-next');
    const finishBtn = document.getElementById('btn-tour-finish');
    const skipBtn = document.getElementById('btn-tour-skip');
    const startBtn = document.getElementById('btn-start-tour');

    if (!backdrop || !ring || !tooltip) return;

    const tourState = {
      active: false,
      stepIndex: 0,
      rafHandle: 0,
      previousFocus: null,
    };

    const setBackgroundInert = (isInert) => {
      for (const selector of ['header.site-header', 'main.main-shell', 'footer.site-footer', 'nav.mobile-bottom-nav']) {
        const node = document.querySelector(selector);
        if (node) node.inert = isInert;
      }
    };

    const positionTooltipCard = (box) => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const gap = 14;
      const margin = 12;

      const cardRect = tooltip.getBoundingClientRect();
      const cardW = cardRect.width || Math.min(vw - 24, 410);
      const cardH = cardRect.height || 240;

      const spaceBelow = vh - (box.top + box.height) - margin;
      const spaceAbove = box.top - margin;

      let top;
      let left = (vw - cardW) / 2;

      if (spaceBelow >= cardH + gap) {
        top = box.top + box.height + gap;
        if (vw >= 900) left = box.left;
      } else if (spaceAbove >= cardH + gap) {
        top = box.top - cardH - gap;
        if (vw >= 900) left = box.left;
      } else {
        top = spaceBelow >= spaceAbove ? Math.min(vh - cardH - margin, box.top + box.height + gap) : margin;
      }

      left = Math.max(margin, Math.min(left, vw - cardW - margin));
      top = Math.max(margin, Math.min(top, vh - cardH - margin));

      tooltip.style.left = `${Math.round(left)}px`;
      tooltip.style.top = `${Math.round(top)}px`;
    };

    const syncGeometry = () => {
      if (!tourState.active) return;
      const step = TOUR_STEPS[tourState.stepIndex];
      let target = step ? document.getElementById(step.targetId) : null;
      if (target && target.getBoundingClientRect().width === 0) {
        target =
          (step.mobileSelector && document.querySelector(step.mobileSelector)) ||
          document.querySelector('.mobile-bottom-nav') ||
          document.getElementById('tour-target-input-area');
      }
      if (!target) return;

      const rect = target.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;

      const computedRadius = parseFloat(window.getComputedStyle(target).borderRadius) || 12;
      const { clipPath, box } = buildCutoutClipPath(rect, 8, Math.max(10, computedRadius));

      backdrop.style.clipPath = clipPath;
      ring.style.left = `${Math.round(box.left)}px`;
      ring.style.top = `${Math.round(box.top)}px`;
      ring.style.width = `${Math.round(box.width)}px`;
      ring.style.height = `${Math.round(box.height)}px`;
      ring.style.borderRadius = `${Math.round(box.radius)}px`;

      positionTooltipCard(box);
    };

    const trackSmoothScroll = (durationMs = 450) => {
      if (tourState.rafHandle) window.cancelAnimationFrame(tourState.rafHandle);
      const start = performance.now();
      const tick = (now) => {
        syncGeometry();
        if (tourState.active && now - start < durationMs) {
          tourState.rafHandle = window.requestAnimationFrame(tick);
        } else {
          tourState.rafHandle = 0;
        }
      };
      tourState.rafHandle = window.requestAnimationFrame(tick);
    };

    const goToStep = (idx) => {
      tourState.stepIndex = Math.max(0, Math.min(idx, TOUR_STEPS.length - 1));
      const step = TOUR_STEPS[tourState.stepIndex];

      if (step.tab && state.studentTab !== step.tab) {
        switchStudentTab(step.tab);
      }

      counterEl.textContent = `Bước ${tourState.stepIndex + 1}/${TOUR_STEPS.length}`;
      titleEl.textContent = step.title;
      descEl.textContent = step.description;
      exampleEl.textContent = step.example;

      dotsEl.textContent = '';
      TOUR_STEPS.forEach((_, i) => {
        const dot = document.createElement('span');
        dot.className = `tour-dot${i === tourState.stepIndex ? ' is-active' : ''}`;
        dotsEl.appendChild(dot);
      });

      prevBtn.hidden = tourState.stepIndex === 0;
      nextBtn.hidden = tourState.stepIndex === TOUR_STEPS.length - 1;
      finishBtn.hidden = tourState.stepIndex !== TOUR_STEPS.length - 1;

      const target = document.getElementById(step.targetId);
      if (target && target.getBoundingClientRect().width > 0) {
        const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        target.scrollIntoView({
          behavior: reducedMotion ? 'auto' : 'smooth',
          block: 'center',
          inline: 'nearest',
        });
      }

      syncGeometry();
      trackSmoothScroll(450);
    };

    const closeTour = (markCompleted = true) => {
      if (!tourState.active) return;
      tourState.active = false;
      if (tourState.rafHandle) window.cancelAnimationFrame(tourState.rafHandle);
      backdrop.hidden = true;
      ring.hidden = true;
      tooltip.hidden = true;
      setBackgroundInert(false);

      document.removeEventListener('keydown', onTourKeydown);
      window.removeEventListener('scroll', syncGeometry, true);
      window.removeEventListener('resize', syncGeometry);

      if (markCompleted) {
        try {
          localStorage.setItem(STORAGE_TOUR_DONE, '1');
        } catch {
          // Ignore storage block
        }
      }
      tourState.previousFocus?.focus?.();
    };

    const onTourKeydown = (e) => {
      if (!tourState.active) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        closeTour(true);
      }
    };

    const startTour = () => {
      tourState.previousFocus = document.activeElement;
      tourState.active = true;
      backdrop.hidden = false;
      ring.hidden = false;
      tooltip.hidden = false;
      setBackgroundInert(true);

      document.addEventListener('keydown', onTourKeydown);
      window.addEventListener('scroll', syncGeometry, true);
      window.addEventListener('resize', syncGeometry);
      goToStep(0);
      tooltip.focus({ preventScroll: true });
    };

    prevBtn.addEventListener('click', () => goToStep(tourState.stepIndex - 1));
    nextBtn.addEventListener('click', () => goToStep(tourState.stepIndex + 1));
    finishBtn.addEventListener('click', () => closeTour(true));
    skipBtn.addEventListener('click', () => closeTour(true));
    backdrop.addEventListener('click', () => closeTour(true));
    startBtn?.addEventListener('click', startTour);

    let seen = false;
    try {
      seen = localStorage.getItem(STORAGE_TOUR_DONE) === '1';
    } catch {
      seen = false;
    }
    if (!seen) {
      window.setTimeout(() => {
        if (!document.querySelector('dialog[open]')) startTour();
      }, 450);
    }
  }

  function initPanicControls() {
    const panicBtn = document.getElementById('btn-panic-exit');
    panicBtn?.addEventListener('click', () => triggerPanicExit());

    let lastEscAt = 0;
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const now = Date.now();
      if (lastEscAt > 0 && now - lastEscAt <= 600) {
        e.preventDefault();
        triggerPanicExit();
        return;
      }
      lastEscAt = now;
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    purgeLegacyBrowserTraces();
    C.initThemeToggle();
    C.initModernWebFallbacks();
    initNavigation();
    initImageDropzone();
    initBreathingGuide();
    initCalmToolkit();
    registerPwaServiceWorker();
    initReportSubmitter();
    initTracker();
    startTrackerPolling();
    initChat();
    initPanicControls();
    C.refreshIcons();
    loadServerConfig();
    initSpotlightTour();
  });
})();
