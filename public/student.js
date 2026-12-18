(() => {
  'use strict';

  const C = window.SafeSchoolCommon;
  const STORAGE_MY_TICKETS = 'safeschool_my_tickets';
  const STORAGE_TOUR_DONE = 'safeschool_tour_done_v2';

  const state = {
    studentTab: 'analyzer',
    currentImageDataUrl: null,
    currentImageName: '',
    lastImageMeta: null,
    lastReport: null,
    lastAnalysis: null,
    activeTrackerCode: null,
    lastTrackerMessagesSig: '',
    trackerRequestSeq: 0,
    trackerPendingExplicit: 0,
    trackerSendingMessage: false,
    chatPreviousInteractionId: null,
    chatHistory: [],
    analyzeAbortController: null,
    chatAbortController: null,
    breathingTimerId: null,
    trackerPollTimerId: null,
  };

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

    if (tabName === 'tracker') {
      renderLocalTicketHistory();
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

  // ==================== IMAGE UPLOAD & CLIENT CANVAS OPTIMIZATION ====================
  function optimizeImageFile(file) {
    return new Promise((resolve, reject) => {
      const startedAt = performance.now();
      const allowed = ['image/png', 'image/jpeg', 'image/webp'];
      if (!allowed.includes(file.type)) {
        reject(new Error('Định dạng ảnh không hợp lệ. Chỉ chấp nhận ảnh chụp màn hình PNG, JPG hoặc WebP.'));
        return;
      }
      if (file.size > 8 * 1024 * 1024) {
        reject(new Error('Ảnh vượt quá kích thước tối đa 8MB.'));
        return;
      }

      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Không thể đọc file ảnh.'));
      reader.onload = () => {
        const rawDataUrl = String(reader.result || '');
        const img = new Image();
        img.onerror = () => {
          resolve({
            dataUrl: rawDataUrl,
            originalBytes: file.size,
            optimizedBytes: Math.round(rawDataUrl.length * 0.75),
            width: 0,
            height: 0,
            durationMs: Math.round(performance.now() - startedAt),
          });
        };
        img.onload = () => {
          const maxDim = 1280;
          let { naturalWidth: width, naturalHeight: height } = img;
          if (!width || !height) {
            width = img.width || maxDim;
            height = img.height || maxDim;
          }

          if (width > maxDim || height > maxDim) {
            const ratio = Math.min(maxDim / width, maxDim / height);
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

          let outUrl = canvas.toDataURL('image/webp', 0.84);
          if (!outUrl.startsWith('data:image/webp')) {
            outUrl = canvas.toDataURL('image/jpeg', 0.84);
          }

          const optimizedBytes = Math.round((outUrl.length - outUrl.indexOf(',') - 1) * 0.75);
          const finalUrl =
            optimizedBytes >= file.size &&
            Math.max(img.naturalWidth || width, img.naturalHeight || height) <= maxDim
              ? rawDataUrl
              : outUrl;
          const finalBytes = finalUrl === rawDataUrl ? file.size : optimizedBytes;

          resolve({
            dataUrl: finalUrl,
            originalBytes: file.size,
            optimizedBytes: finalBytes,
            width,
            height,
            durationMs: Math.max(1, Math.round(performance.now() - startedAt)),
          });
        };
        img.src = rawDataUrl;
      };
      reader.readAsDataURL(file);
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
        compressMetaEl.textContent =
          savedPct > 0
            ? `${dims}${C.formatByteSize(optimized.originalBytes)} → ${C.formatByteSize(
                optimized.optimizedBytes
              )} (-${savedPct}%)`
            : `${dims}${C.formatByteSize(optimized.optimizedBytes)} · Sẵn sàng`;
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

  function saveLocalTicketCode(tokenId, riskLevel) {
    let list = [];
    try {
      list = JSON.parse(localStorage.getItem(STORAGE_MY_TICKETS) || '[]');
      if (!Array.isArray(list)) list = [];
    } catch {
      list = [];
    }
    const filtered = list.filter((item) => item.code !== tokenId);
    filtered.unshift({ code: tokenId, riskLevel, createdAt: new Date().toISOString() });
    try {
      localStorage.setItem(STORAGE_MY_TICKETS, JSON.stringify(filtered.slice(0, 12)));
    } catch {
      // Ignore storage blocks
    }
  }

  function renderLocalTicketHistory() {
    const box = document.getElementById('local-history-box');
    const chips = document.getElementById('local-history-chips');
    let list = [];
    try {
      list = JSON.parse(localStorage.getItem(STORAGE_MY_TICKETS) || '[]');
      if (!Array.isArray(list)) list = [];
    } catch {
      list = [];
    }

    if (list.length === 0) {
      box.hidden = true;
      chips.textContent = '';
      return;
    }

    chips.textContent = '';
    for (const item of list) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'history-chip';
      btn.textContent = item.code;
      btn.addEventListener('click', () => {
        document.getElementById('lookup-code').value = item.code;
        loadTrackerTicket(item.code);
      });
      chips.appendChild(btn);
    }
    box.hidden = false;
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
        dedupChip.textContent = `Tái sử dụng kết quả (${deduplication.duplicateOfTokenId || 'Cache'})`;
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

    if (ocrBlock && ocrText && ocrText.trim()) {
      ocrTextEl.textContent = ocrText;
      if (ocrMetaEl) {
        ocrMetaEl.textContent = ocrMeta?.fromCache
          ? 'Lấy từ bộ nhớ OCR đã xử lý trước đó.'
          : `Local OCR (vie+eng) · Độ rõ chữ ${ocrMeta?.confidence || 0}% · ${ocrMeta?.durationMs || 0}ms${
              ocrMeta?.darkModeInverted ? ' · Tự động đảo nền tối' : ''
            }`;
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

    if (report && report.tokenId) {
      receiptCodeEl.textContent = report.tokenId;
      receiptEl.hidden = false;
      saveLocalTicketCode(report.tokenId, riskLevel);
    }

    emptyEl.hidden = true;
    contentEl.hidden = false;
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
    ctx.fillText('SAFESCHOOL AI — LÁ CHẮN SỐ HỌC ĐƯỜNG', 56, 86);

    ctx.fillStyle = '#CBD5E1';
    ctx.font = '500 18px "Be Vietnam Pro", Arial, sans-serif';
    ctx.fillText('Thẻ Mã Tra Cứu Ẩn Danh (Zero-Identity 100%)', 56, 122);

    ctx.fillStyle = 'rgba(15, 118, 110, 0.25)';
    ctx.fillRect(56, 162, 848, 150);
    ctx.strokeStyle = '#2DD4BF';
    ctx.lineWidth = 2;
    ctx.strokeRect(56, 162, 848, 150);

    ctx.fillStyle = '#99F6E4';
    ctx.font = '600 18px "Be Vietnam Pro", Arial, sans-serif';
    ctx.fillText('TOKEN ID TRA CỨU & CHAT 2 CHIỀU CÙNG TỔ TƯ VẤN:', 84, 204);

    ctx.fillStyle = '#FFFFFF';
    ctx.font = 'bold 56px "JetBrains Mono", monospace';
    ctx.fillText(code, 84, 280);

    const riskLabel = (C.RISK_META[riskLevel] && C.RISK_META[riskLevel].label) || 'Đang theo dõi';
    ctx.fillStyle = '#E2E8F0';
    ctx.font = '600 20px "Be Vietnam Pro", Arial, sans-serif';
    ctx.fillText(`Phân loại: ${riskLabel}`, 56, 366);
    ctx.fillText(`Thời gian: ${C.formatDateTime(new Date().toISOString())}`, 56, 402);

    ctx.fillStyle = '#94A3B8';
    ctx.font = '500 16px "Be Vietnam Pro", Arial, sans-serif';
    ctx.fillText('Giữ kín Token ID này để nhắn tin ẩn danh với Thầy/Cô & Trợ lý AI 24/7.', 56, 456);
    ctx.fillText(
      'Team Victer - DNT (Nguyễn Tiến Đức) · Trường THPT Tôn Đức Thắng, xã Tà Lài, Thành phố Đồng Nai',
      56,
      488
    );

    const dataUrl = canvas.toDataURL('image/png');
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = `SafeSchool-${code}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    C.showToast(`Đã tải ảnh thẻ mã ${code}.png về máy.`, 'success');
  }

  function initReportSubmitter() {
    const form = document.getElementById('report-submit-form');
    const textInput = document.getElementById('report-text');
    const noteInput = document.getElementById('student-note');
    const submitBtn = document.getElementById('btn-analyze-submit');
    const resetBtn = document.getElementById('btn-analyze-reset');
    const loadingEl = document.getElementById('analyze-loading');
    const errorEl = document.getElementById('analyze-error');
    const elapsedBadge = document.getElementById('analyze-elapsed-badge');
    const instantBanner = document.getElementById('instant-first-aid-banner');
    const instantTitle = document.getElementById('instant-fa-title');
    const instantBody = document.getElementById('instant-fa-body');

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      C.setInlineAlert(errorEl, '');

      const text = textInput.value.trim();
      const studentNote = noteInput.value.trim();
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
        renderReportOutcome(finalPayload);

        if (window.innerWidth < 960) {
          document.getElementById('analysis-result-panel')?.scrollIntoView({
            behavior: 'smooth',
            block: 'start',
          });
        }

        const tokenId = finalPayload.report?.tokenId;
        if (tokenId) {
          C.showToast(`Đã tiếp nhận ẩn danh! Mã tra cứu của bạn: ${tokenId}`, 'success');
        }
        C.announceSR(
          `Đã hoàn tất. ${C.RISK_META[finalPayload.analysis.risk_level]?.label || ''}. Mã hồ sơ ${tokenId || ''}.`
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
      clearAttachedImage();
      C.setInlineAlert(errorEl, '');
      state.lastAnalysis = null;
      state.lastReport = null;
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

    document.getElementById('btn-download-receipt')?.addEventListener('click', () => {
      const code = document.getElementById('receipt-code').textContent.trim();
      downloadTicketReceiptCard(code, state.lastAnalysis?.risk_level);
    });

    document.getElementById('btn-goto-tracker').addEventListener('click', () => {
      const code = document.getElementById('receipt-code').textContent.trim();
      switchStudentTab('tracker');
      document.getElementById('lookup-code').value = code;
      loadTrackerTicket(code);
    });
  }

  // ==================== TRACKER & 2-WAY ANONYMOUS CHAT ====================
  async function loadTrackerTicket(rawCode, { silent = false, keepActiveOnError = false } = {}) {
    if (silent && (state.trackerPendingExplicit > 0 || state.trackerSendingMessage)) {
      return false;
    }

    const code = String(rawCode || '').trim().toUpperCase();
    const errorEl = document.getElementById('lookup-error');
    const emptyEl = document.getElementById('tracker-empty-state');
    const detailEl = document.getElementById('tracker-detail');

    if (!silent) {
      C.setInlineAlert(errorEl, '');
    }
    if (!/^SH-[A-Z0-9]{6,10}$/.test(code)) {
      if (silent) return false;
      state.trackerRequestSeq += 1;
      state.activeTrackerCode = null;
      state.lastTrackerMessagesSig = '';
      C.setInlineAlert(errorEl, 'Vui lòng nhập đúng định dạng Token ID (ví dụ: SH-8F3K2P9A).');
      emptyEl.hidden = false;
      detailEl.hidden = true;
      return false;
    }

    const reqSeq = ++state.trackerRequestSeq;
    if (!silent) {
      state.trackerPendingExplicit += 1;
    }

    try {
      const data = await C.apiFetch(`/api/reports/${encodeURIComponent(code)}`);
      if (reqSeq !== state.trackerRequestSeq) return false;
      if (silent && state.activeTrackerCode !== code) return false;

      const report = data.report || data.ticket;
      const messages = data.messages || [];
      state.activeTrackerCode = report.tokenId;
      C.setInlineAlert(errorEl, '');

      document.getElementById('tracker-ticket-code').textContent = report.tokenId;

      const statusMeta = C.STATUS_META[report.status] || C.STATUS_META.pending;
      const statusBadge = document.getElementById('tracker-status-badge');
      statusBadge.className = `status-pill ${statusMeta.cls}`;
      statusBadge.textContent = statusMeta.label;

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

      emptyEl.hidden = true;
      detailEl.hidden = false;

      const msgListEl = document.getElementById('student-messages-list');
      const nextMsgSig = C.buildMessagesSignature(report.tokenId, messages);
      if (nextMsgSig !== state.lastTrackerMessagesSig) {
        state.lastTrackerMessagesSig = nextMsgSig;
        C.renderMessagesThread(msgListEl, messages, 'STUDENT');
      }

      return true;
    } catch (err) {
      if (reqSeq !== state.trackerRequestSeq) return false;
      if (silent) return false;
      if (keepActiveOnError && err.status !== 400 && err.status !== 404) {
        C.showToast(err.message, 'error');
        return false;
      }
      state.activeTrackerCode = null;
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
        loadTrackerTicket(state.activeTrackerCode, { silent: true });
      }
    }, 12000);
  }

  function initTracker() {
    const lookupForm = document.getElementById('lookup-form');
    const lookupInput = document.getElementById('lookup-code');
    const replyForm = document.getElementById('student-reply-form');
    const replyInput = document.getElementById('student-reply-input');
    const replyBtn = document.getElementById('btn-student-reply');
    const askAiCheck = document.getElementById('student-ask-ai-check');

    C.attachImeSafeEnter(replyInput, replyForm);

    lookupForm.addEventListener('submit', (e) => {
      e.preventDefault();
      loadTrackerTicket(lookupInput.value);
    });

    document.getElementById('btn-refresh-tracker').addEventListener('click', async () => {
      if (state.activeTrackerCode) {
        const ok = await loadTrackerTicket(state.activeTrackerCode, { keepActiveOnError: true });
        if (ok) {
          C.showToast('Đã cập nhật trạng thái và tin nhắn mới nhất.', 'default');
        }
      }
    });

    document.getElementById('btn-tracker-view-image').addEventListener('click', () => {
      C.openLightbox(document.getElementById('tracker-evidence-img').src);
    });

    document.getElementById('btn-clear-local-history').addEventListener('click', () => {
      try {
        localStorage.removeItem(STORAGE_MY_TICKETS);
      } catch {
        // Ignore storage blocks
      }
      renderLocalTicketHistory();
      C.showToast('Đã xóa danh sách mã lưu trên trình duyệt này.', 'default');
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
        await C.apiFetch(`/api/reports/${encodeURIComponent(state.activeTrackerCode)}/messages`, {
          method: 'POST',
          body: JSON.stringify({ content, askAi }),
        });
        replyInput.value = '';
        await loadTrackerTicket(state.activeTrackerCode);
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
        'Dùng Token ID (SH-XXXXXXXX) để theo dõi tiến độ xử lý, nhận phản hồi từ Thầy/Cô Tổ Tư vấn và trò chuyện thêm cùng Trợ lý AI.',
      example: 'Nhấn Sao chép nhanh hoặc Tải ảnh thẻ mã (.PNG) để không quên mã hồ sơ.',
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

  document.addEventListener('DOMContentLoaded', () => {
    C.initThemeToggle();
    C.initModernWebFallbacks();
    initNavigation();
    initImageDropzone();
    initBreathingGuide();
    initReportSubmitter();
    initTracker();
    startTrackerPolling();
    initChat();
    C.refreshIcons();
    loadServerConfig();
    initSpotlightTour();
  });
})();
