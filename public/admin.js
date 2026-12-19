(() => {
  'use strict';

  const C = window.SafeSchoolCommon;
  const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
  const DEFAULT_ALLOWED_TAGS = [
    'Body Shaming',
    'Tẩy chay/Cô lập',
    'Đe dọa bạo lực',
    'Tống tiền/Ảnh nhạy cảm',
    'Khủng hoảng tâm lý',
    'Tin báo giả/Spam',
  ];

  const state = {
    user: null,
    activeTab: 'reports',
    filterStatus: '',
    filterRisk: '',
    searchQuery: '',
    selectedCaseCode: null,
    selectedReport: null,
    selectedReportTags: [],
    lastDetailMessagesSig: '',
    detailRequestSeq: 0,
    explicitDetailSeq: 0,
    dashboardRequestSeq: 0,
    lastAnalytics: null,
    lastAnalyticsSig: '',
    lastReports: [],
    lastUrgentCount: null,
    lastLoadedReportStatus: null,
    leaderboardTimeframe: 'all',
    users: [],
    allowedTags: [...DEFAULT_ALLOWED_TAGS],
    quickTemplates: [],
    templatesLoaded: false,
    auditPage: 1,
    auditTotalPages: 1,
    trendMode: 'weekly',
    riskChart: null,
    categoryChart: null,
    trendsChart: null,
    alertEventSource: null,
    pollTimerId: null,
    idleTimerId: null,
    lastIdleResetAt: 0,
    soundEnabled: true,
    audioCtx: null,
  };

  // ==================== 30-MINUTE AUTO SESSION TIMEOUT ====================
  function clearIdleTimer() {
    if (state.idleTimerId) {
      window.clearTimeout(state.idleTimerId);
      state.idleTimerId = null;
    }
  }

  function resetIdleTimer(force = false) {
    if (!state.user) {
      clearIdleTimer();
      return;
    }
    const now = Date.now();
    if (!force && now - state.lastIdleResetAt < 1000) return;
    state.lastIdleResetAt = now;
    clearIdleTimer();
    state.idleTimerId = window.setTimeout(() => {
      if (state.user) {
        handleLogout(false);
        C.showToast(
          'Phiên làm việc đã tự động đăng xuất sau 30 phút không hoạt động để bảo mật dữ liệu.',
          'default'
        );
      }
    }, IDLE_TIMEOUT_MS);
  }

  function initIdleTimeoutTracking() {
    const onActivity = () => {
      if (state.user) resetIdleTimer(false);
    };
    window.addEventListener('pointerdown', onActivity, { passive: true });
    window.addEventListener('keydown', onActivity, { passive: true });
    window.addEventListener('scroll', onActivity, { passive: true });
  }

  // ==================== FORCE CHANGE PASSWORD MODAL ====================
  function openChangePasswordModal(forced = false) {
    const dialog = document.getElementById('force-change-pw-dialog');
    const closeBtn = document.getElementById('btn-fcp-close');
    const currentGroup = document.getElementById('fcp-current-group');
    const currentInput = document.getElementById('fcp-current-password');
    const newInput = document.getElementById('fcp-new-password');
    const confirmInput = document.getElementById('fcp-confirm-password');
    const errEl = document.getElementById('fcp-error');
    const descEl = document.getElementById('fcp-desc');
    const logoutBtn = document.getElementById('btn-fcp-logout');
    if (!dialog) return;

    C.setInlineAlert(errEl, '');
    if (currentInput) currentInput.value = '';
    if (newInput) newInput.value = '';
    if (confirmInput) confirmInput.value = '';

    const isForced = Boolean(forced || state.user?.mustChangePassword);
    dialog.dataset.forced = isForced ? '1' : '0';
    if (closeBtn) closeBtn.hidden = isForced;
    if (logoutBtn) logoutBtn.hidden = !isForced;
    if (currentGroup) currentGroup.hidden = isForced;
    if (currentInput) currentInput.required = !isForced;
    if (descEl) {
      descEl.textContent = isForced
        ? 'Tài khoản của bạn được cấp mật khẩu khởi tạo hoặc vừa đặt lại. Vui lòng tạo mật khẩu mạnh mới trước khi tiếp tục.'
        : 'Nhập mật khẩu hiện tại và đặt mật khẩu mới đáp ứng chuẩn an toàn.';
    }

    if (!dialog.open) {
      dialog.showModal();
    }
  }

  // ==================== REAL-TIME WEB AUDIO SIREN CHIME (LEVEL 3) ====================
  function unlockAudioContext() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!state.audioCtx) {
      state.audioCtx = new AudioCtx();
    }
    if (state.audioCtx.state === 'suspended') {
      state.audioCtx.resume().catch(() => {});
    }
    return state.audioCtx;
  }

  function playUrgentAlertSound() {
    if (!state.soundEnabled) return;
    try {
      const ctx = unlockAudioContext();
      if (!ctx) return;
      const now = ctx.currentTime;
      const freqs = [880, 660, 880];
      freqs.forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, now + i * 0.18);
        gain.gain.setValueAtTime(0.001, now + i * 0.18);
        gain.gain.exponentialRampToValueAtTime(0.18, now + i * 0.18 + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.18 + 0.16);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + i * 0.18);
        osc.stop(now + i * 0.18 + 0.17);
      });
    } catch {
      // Bỏ qua nếu trình duyệt chưa cho phép autoplay audio
    }
  }

  function updateUrgentBanner(urgentActiveCount, reports) {
    const banner = document.getElementById('urgent-alert-banner');
    const textEl = document.getElementById('urgent-alert-text');
    if (!banner || !textEl) return;

    const activeUrgentReports = (reports || []).filter(
      (r) =>
        Number(r.riskLevel) === 3 &&
        !['RESOLVED', 'SEALED_ARCHIVE', 'DELETED', 'resolved'].includes(r.status)
    );
    const count = Math.max(Number(urgentActiveCount || 0), activeUrgentReports.length);

    if (count > 0) {
      textEl.textContent = `Có ${count} ca Mức 3 (Báo động đỏ) chưa xử lý xong — cần Tổ Tư vấn can thiệp ngay lập tức!`;
      banner.hidden = false;
    } else {
      banner.hidden = true;
    }
  }

  // ==================== CHARTS (3 RISK LEVELS + CATEGORIES + TRENDS) ====================
  function renderCharts(analytics, { forceRedraw = false } = {}) {
    state.lastAnalytics = analytics || null;
    const emptyEl = document.getElementById('analytics-empty-state');
    const chartsGrid = document.getElementById('analytics-charts-grid');

    if (!analytics || analytics.total === 0) {
      state.lastAnalyticsSig = '';
      if (state.riskChart) {
        state.riskChart.destroy();
        state.riskChart = null;
      }
      if (state.categoryChart) {
        state.categoryChart.destroy();
        state.categoryChart = null;
      }
      chartsGrid.hidden = true;
      emptyEl.hidden = false;
      renderTrendsChart(analytics);
      return;
    }

    emptyEl.hidden = true;
    chartsGrid.hidden = false;

    if (typeof window.Chart !== 'function') return;

    const isDark = document.documentElement.classList.contains('dark');
    const nextSig = JSON.stringify({
      isDark,
      byRisk: analytics.byRisk || {},
      byCategory: analytics.byCategory || [],
    });
    if (!forceRedraw && nextSig === state.lastAnalyticsSig && state.riskChart && state.categoryChart) {
      renderTrendsChart(analytics);
      return;
    }
    state.lastAnalyticsSig = nextSig;
    const textColor = isDark ? '#F1F5F9' : '#0F172A';
    const gridColor = isDark ? 'rgba(148, 163, 184, 0.16)' : 'rgba(15, 23, 42, 0.08)';
    const borderSurface = isDark ? '#1E293B' : '#FFFFFF';
    const barColor = isDark ? '#38BDF8' : '#0284C7';

    const byRisk = analytics.byRisk || {};
    const riskCounts = [Number(byRisk[3] || 0), Number(byRisk[2] || 0), Number(byRisk[1] || 0)];

    const riskCtx = document.getElementById('chart-risk').getContext('2d');
    if (state.riskChart) state.riskChart.destroy();
    state.riskChart = new window.Chart(riskCtx, {
      type: 'doughnut',
      data: {
        labels: [
          'Mức 3 – Khẩn cấp (Báo động đỏ)',
          'Mức 2 – Trung bình (Can thiệp)',
          'Mức 1 – Thấp (Cảnh báo)',
        ],
        datasets: [
          {
            data: riskCounts,
            backgroundColor: ['#e11d48', '#f59e0b', '#10b981'],
            borderWidth: 2,
            borderColor: borderSurface,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            position: 'bottom',
            labels: {
              color: textColor,
              boxWidth: 12,
              font: { family: "'Be Vietnam Pro', sans-serif", size: 12 },
            },
          },
        },
      },
    });

    const catLabels = (analytics.byCategory || []).map((item) => item.category);
    const catValues = (analytics.byCategory || []).map((item) => item.count);

    const catCtx = document.getElementById('chart-category').getContext('2d');
    if (state.categoryChart) state.categoryChart.destroy();
    state.categoryChart = new window.Chart(catCtx, {
      type: 'bar',
      data: {
        labels: catLabels,
        datasets: [
          {
            label: 'Số hồ sơ thực tế',
            data: catValues,
            backgroundColor: barColor,
            borderRadius: 6,
          },
        ],
      },
      options: {
        indexAxis: 'y',
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          x: {
            beginAtZero: true,
            grid: { color: gridColor },
            ticks: { precision: 0, color: textColor },
          },
          y: {
            grid: { display: false },
            ticks: { color: textColor, font: { family: "'Be Vietnam Pro', sans-serif", size: 11 } },
          },
        },
        plugins: { legend: { display: false } },
      },
    });

    renderTrendsChart(analytics);
  }

  function renderTrendsChart(analytics) {
    const canvas = document.getElementById('chart-trends');
    if (!canvas || typeof window.Chart !== 'function') return;

    const buckets =
      state.trendMode === 'monthly'
        ? analytics?.monthlyBuckets || []
        : analytics?.weeklyBuckets || [];

    const isDark = document.documentElement.classList.contains('dark');
    const textColor = isDark ? '#F1F5F9' : '#0F172A';
    const gridColor = isDark ? 'rgba(148, 163, 184, 0.16)' : 'rgba(15, 23, 42, 0.08)';

    const labels = buckets.map((b) => b.label || '');
    const totals = buckets.map((b) => Number(b.count || 0));
    const urgents = buckets.map((b) => Number(b.urgentCount || 0));

    if (state.trendsChart) state.trendsChart.destroy();
    state.trendsChart = new window.Chart(canvas.getContext('2d'), {
      type: 'bar',
      data: {
        labels: labels.length ? labels : ['Chưa có dữ liệu'],
        datasets: [
          {
            label: 'Tổng hồ sơ',
            data: totals.length ? totals : [0],
            backgroundColor: isDark ? '#2DD4BF' : '#0F766E',
            borderRadius: 6,
          },
          {
            label: 'Mức 3 (Khẩn cấp)',
            data: urgents.length ? urgents : [0],
            backgroundColor: '#e11d48',
            borderRadius: 6,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          x: {
            grid: { display: false },
            ticks: { color: textColor, font: { family: "'Be Vietnam Pro', sans-serif", size: 11 } },
          },
          y: {
            beginAtZero: true,
            grid: { color: gridColor },
            ticks: { precision: 0, color: textColor },
          },
        },
        plugins: {
          legend: {
            position: 'bottom',
            labels: {
              color: textColor,
              font: { family: "'Be Vietnam Pro', sans-serif", size: 12 },
            },
          },
        },
      },
    });
  }

  function getFilteredReports() {
    const q = String(state.searchQuery || '').trim().toLowerCase();
    if (!q) return state.lastReports || [];
    return (state.lastReports || []).filter((item) => {
      const hay = `${item.caseCode || ''} ${item.category || ''} ${item.textContent || ''} ${
        item.ocrText || ''
      } ${(item.tags || []).join(' ')} ${item.assignedCounselor || ''}`.toLowerCase();
      return hay.includes(q);
    });
  }

  // ==================== TEMPLATES & GOVERNANCE HELPERS ====================
  async function loadCounselorTemplates() {
    if (!state.user || state.user.mustChangePassword) return;
    try {
      const data = await C.apiFetch('/api/counselor/templates');
      if (Array.isArray(data.allowedTags) && data.allowedTags.length > 0) {
        state.allowedTags = data.allowedTags;
      }
      state.quickTemplates = Array.isArray(data.templates) ? data.templates : [];
      state.templatesLoaded = true;
      renderQuickTemplatesSelect();
      if (state.selectedReport) {
        renderCaseTags(state.selectedReportTags);
      }
    } catch {
      // Keep default fallback tags
    }
  }

  function renderQuickTemplatesSelect() {
    const select = document.getElementById('cd-quick-template-select');
    if (!select) return;
    select.textContent = '';
    const defaultOpt = document.createElement('option');
    defaultOpt.value = '';
    defaultOpt.textContent = '-- Chọn mẫu phản hồi nhanh --';
    select.appendChild(defaultOpt);

    for (const tpl of state.quickTemplates) {
      const opt = document.createElement('option');
      opt.value = tpl.id || tpl.title;
      opt.textContent = tpl.tag ? `[${tpl.tag}] ${tpl.title}` : tpl.title;
      select.appendChild(opt);
    }
  }

  function populateAssigneeSelect(selectedUsername = '') {
    const select = document.getElementById('cd-assign-select');
    if (!select) return;
    select.textContent = '';
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = '-- Chọn Tư vấn viên --';
    select.appendChild(placeholder);

    for (const u of state.users) {
      if (!u.isActive) continue;
      const opt = document.createElement('option');
      opt.value = u.username;
      opt.textContent = `${u.fullName} (@${u.username})`;
      select.appendChild(opt);
    }
    select.value = selectedUsername || '';
  }

  function renderCaseTags(activeTags) {
    const wrap = document.getElementById('cd-tags-chips');
    if (!wrap) return;
    wrap.textContent = '';
    const currentSet = new Set(Array.isArray(activeTags) ? activeTags : []);

    for (const tag of state.allowedTags) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isActive = currentSet.has(tag);
      btn.className = `case-tag-chip${isActive ? ' is-active' : ''}`;
      btn.setAttribute('aria-pressed', String(isActive));
      btn.textContent = tag;
      btn.addEventListener('click', () => handleToggleCaseTag(tag));
      wrap.appendChild(btn);
    }
  }

  async function handleToggleCaseTag(tag) {
    if (!state.selectedCaseCode) return;
    const prevTags = [...state.selectedReportTags];
    const nextSet = new Set(prevTags);
    if (nextSet.has(tag)) {
      nextSet.delete(tag);
    } else {
      nextSet.add(tag);
    }
    const nextTags = Array.from(nextSet);
    state.selectedReportTags = nextTags;
    renderCaseTags(nextTags);

    try {
      await C.apiFetch(`/api/counselor/reports/${encodeURIComponent(state.selectedCaseCode)}/tags`, {
        method: 'PATCH',
        body: JSON.stringify({ tags: nextTags }),
      });
      C.showToast('Đã cập nhật thẻ phân loại sự việc.', 'success');
      await refreshDashboard({ preserveQueueScroll: true });
    } catch (err) {
      state.selectedReportTags = prevTags;
      renderCaseTags(prevTags);
      if (err.code === 'MUST_CHANGE_PASSWORD') {
        openChangePasswordModal(true);
      } else {
        C.showToast(err.message, 'error');
      }
    }
  }

  function renderRiskHistory(riskHistory) {
    const listEl = document.getElementById('cd-risk-history-list');
    if (!listEl) return;
    listEl.textContent = '';
    const items = Array.isArray(riskHistory) ? riskHistory : [];
    if (items.length === 0) {
      listEl.hidden = true;
      return;
    }

    for (const entry of items.slice().reverse()) {
      const li = document.createElement('li');
      const fromLbl = C.RISK_META[entry.fromLevel]?.shortLabel || `Mức ${entry.fromLevel}`;
      const toLbl = C.RISK_META[entry.toLevel]?.shortLabel || `Mức ${entry.toLevel}`;
      li.textContent = `${fromLbl} → ${toLbl}: ${entry.reason || '(Không ghi lý do)'} · @${
        entry.changedBy || 'Tư vấn viên'
      } (${C.formatDateTime(entry.changedAt)})`;
      listEl.appendChild(li);
    }
    listEl.hidden = false;
  }

  function renderInternalNotes(internalNotes) {
    const listEl = document.getElementById('cd-internal-notes-list');
    if (!listEl) return;
    listEl.textContent = '';
    const notes = Array.isArray(internalNotes) ? internalNotes : [];
    if (notes.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'field-hint';
      empty.textContent = 'Chưa có ghi chú nội bộ nào cho ca này.';
      listEl.appendChild(empty);
      return;
    }

    for (const note of notes) {
      const card = document.createElement('div');
      card.className = 'internal-note-item';

      const head = document.createElement('div');
      head.className = 'internal-note-meta';
      const author = document.createElement('strong');
      author.textContent = `${note.authorName || note.authorUsername || 'Tư vấn viên'} (${
        note.authorRole === 'SUPER_ADMIN' ? 'Tổ trưởng' : 'Tư vấn viên'
      })`;
      const time = document.createElement('span');
      time.textContent = C.formatDateTime(note.createdAt);
      head.append(author, time);

      const body = document.createElement('p');
      body.className = 'internal-note-body';
      body.textContent = note.content || '';

      card.append(head, body);
      listEl.appendChild(card);
    }
  }

  // ==================== TRIAGE QUEUE & REPORT DETAIL ====================
  function renderTriageQueue(reports, { preserveScroll = false } = {}) {
    const emptyEl = document.getElementById('triage-empty-state');
    const listEl = document.getElementById('triage-queue-list');
    const prevScrollTop = preserveScroll ? listEl.scrollTop : 0;
    listEl.textContent = '';

    if (!reports || reports.length === 0) {
      emptyEl.hidden = false;
      return;
    }

    emptyEl.hidden = true;
    for (const item of reports) {
      const caseCode = item.caseCode || '';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('role', 'listitem');
      const isLevel3Unresolved =
        Number(item.riskLevel) === 3 &&
        !['RESOLVED', 'SEALED_ARCHIVE', 'DELETED', 'resolved'].includes(item.status);
      btn.className = `triage-item${state.selectedCaseCode === caseCode ? ' is-selected' : ''}${
        isLevel3Unresolved ? ' is-urgent-level-3' : ''
      }`;

      const top = document.createElement('div');
      top.className = 'triage-item-top';

      const codeSpan = document.createElement('code');
      codeSpan.className = 'ticket-code-pill';
      codeSpan.textContent = caseCode;

      const riskMeta = C.RISK_META[item.riskLevel] || C.RISK_META[1];
      const riskSpan = document.createElement('span');
      riskSpan.className = `risk-pill ${riskMeta.cls}${isLevel3Unresolved ? ' is-flashing' : ''}`;
      riskSpan.textContent = riskMeta.shortLabel;

      const statusMeta = C.STATUS_META[item.status] || C.STATUS_META.NEW;
      const statusSpan = document.createElement('span');
      statusSpan.className = `status-pill ${statusMeta.cls}`;
      statusSpan.textContent = statusMeta.label;

      top.append(codeSpan, riskSpan, statusSpan);

      const authScore = Number.isFinite(Number(item.authenticityScore))
        ? Math.max(0, Math.min(100, Math.round(Number(item.authenticityScore))))
        : 100;
      const tags = Array.isArray(item.tags) ? item.tags : [];
      let badgesRow = null;
      if (item.suspectedAiOrEdited || item.isChatLocked || item.deleteProposed || item.aiEngine === 'LOCAL_FALLBACK' || tags.length > 0) {
        badgesRow = document.createElement('div');
        badgesRow.className = 'triage-item-forensics';
        if (item.aiEngine === 'LOCAL_FALLBACK') {
          const fbPill = document.createElement('span');
          fbPill.className = 'ai-engine-pill is-fallback';
          fbPill.textContent = 'Xử lý dự phòng tự động';
          badgesRow.appendChild(fbPill);
        }
        if (item.suspectedAiOrEdited) {
          const warnPill = document.createElement('span');
          warnPill.className = 'forensics-pill is-warning';
          warnPill.textContent = `Nghi ngờ AI/Chỉnh sửa · ${authScore}/100`;
          badgesRow.appendChild(warnPill);
        }
        if (item.isChatLocked) {
          const lockPill = document.createElement('span');
          lockPill.className = 'chat-locked-pill';
          lockPill.textContent = 'Chat khóa';
          badgesRow.appendChild(lockPill);
        }
        if (item.deleteProposed) {
          const propPill = document.createElement('span');
          propPill.className = 'delete-proposed-pill';
          propPill.textContent = 'Đề xuất xóa (tin rác)';
          badgesRow.appendChild(propPill);
        }
        for (const tag of tags.slice(0, 3)) {
          const tagPill = document.createElement('span');
          tagPill.className = 'triage-tag-pill';
          tagPill.textContent = tag;
          badgesRow.appendChild(tagPill);
        }
      }

      const cat = document.createElement('div');
      cat.className = 'triage-item-cat';
      cat.textContent = item.isDuplicate ? `[Trùng lặp] ${item.category}` : item.category;

      const preview = document.createElement('div');
      preview.className = 'triage-item-preview';
      preview.textContent =
        item.textContent ||
        item.ocrText ||
        item.studentNote ||
        (item.hasImage ? '[Hồ sơ đính kèm ảnh chụp màn hình]' : '(Không có mô tả)');

      const foot = document.createElement('div');
      foot.className = 'triage-item-foot';

      const leftFoot = document.createElement('span');
      const assigneeText = item.assignedCounselor ? ` · @${item.assignedCounselor}` : '';
      leftFoot.textContent = `${C.GRADE_META[item.gradeLevel] || 'Ẩn danh'} · ${
        item.messageCount || 0
      } tin nhắn${assigneeText}`;

      const rightFoot = document.createElement('span');
      rightFoot.textContent = C.formatDateTime(item.createdAt);

      foot.append(leftFoot, rightFoot);
      if (badgesRow) {
        btn.append(top, badgesRow, cat, preview, foot);
      } else {
        btn.append(top, cat, preview, foot);
      }

      btn.addEventListener('click', () => {
        loadReportDetail(caseCode, true, { explicit: true });
      });

      listEl.appendChild(btn);
    }

    if (preserveScroll) {
      listEl.scrollTop = prevScrollTop;
    }
  }

  async function loadReportDetail(caseCode, scrollOnMobile = false, { explicit = false } = {}) {
    if (explicit) {
      state.explicitDetailSeq += 1;
    }
    const reqSeq = ++state.detailRequestSeq;
    try {
      const data = await C.apiFetch(`/api/counselor/reports/${encodeURIComponent(caseCode)}`);
      if (reqSeq !== state.detailRequestSeq) return;
      const report = data.report || data.ticket;
      const messages = data.messages || [];
      const currentCaseCode = report.caseCode;
      const switchedCase = state.selectedCaseCode !== currentCaseCode;
      state.selectedCaseCode = currentCaseCode;
      state.selectedReport = report;
      state.selectedReportTags = Array.isArray(report.tags) ? [...report.tags] : [];
      if (switchedCase) {
        const riskReasonInput = document.getElementById('cd-risk-reason');
        const internalNoteInput = document.getElementById('cd-internal-note-input');
        if (riskReasonInput) riskReasonInput.value = '';
        if (internalNoteInput) internalNoteInput.value = '';
      }

      for (const node of document.querySelectorAll('.triage-item')) {
        const c = node.querySelector('code')?.textContent;
        node.classList.toggle('is-selected', c === currentCaseCode);
      }

      document.getElementById('cd-code').textContent = currentCaseCode;

      const riskMeta = C.RISK_META[report.riskLevel] || C.RISK_META[1];
      const riskEl = document.getElementById('cd-risk');
      riskEl.className = `risk-pill ${riskMeta.cls}`;
      riskEl.textContent = riskMeta.label;

      document.getElementById('cd-grade').textContent = C.GRADE_META[report.gradeLevel] || 'Ẩn danh';

      const assigneePill = document.getElementById('cd-assignee-pill');
      if (assigneePill) {
        assigneePill.textContent = report.assignedCounselor
          ? `Phụ trách: ${report.assignedCounselorName || `@${report.assignedCounselor}`}`
          : 'Chưa phân công';
        assigneePill.classList.toggle('is-assigned', Boolean(report.assignedCounselor));
      }

      const chatLockedPill = document.getElementById('cd-chat-locked-pill');
      if (chatLockedPill) {
        chatLockedPill.hidden = !report.isChatLocked;
      }

      const deleteProposedPill = document.getElementById('cd-delete-proposed-pill');
      if (deleteProposedPill) {
        deleteProposedPill.hidden = !report.deleteProposed;
        if (report.deleteProposed) {
          deleteProposedPill.textContent = `Đề xuất xóa bởi @${report.deleteProposedBy || 'tuvan'}`;
        }
      }

      const dupBadge = document.getElementById('cd-dup-badge');
      if (dupBadge) {
        if (report.isDuplicate) {
          dupBadge.textContent = `Trùng với ${report.duplicateOfCaseCode || 'hồ sơ trước'}`;
          dupBadge.hidden = false;
        } else {
          dupBadge.hidden = true;
        }
      }

      const aiEnginePill = document.getElementById('cd-ai-engine-pill');
      if (aiEnginePill) {
        const engine = report.aiEngine || 'CLOUD_GEMINI';
        if (engine === 'LOCAL_FALLBACK') {
          aiEnginePill.textContent = 'Phân tích dự phòng tự động';
          aiEnginePill.className = 'ai-engine-pill is-fallback';
          aiEnginePill.hidden = false;
        } else if (engine === 'DEDUP_CACHE') {
          aiEnginePill.textContent = 'Dùng lại kết quả tương tự';
          aiEnginePill.className = 'ai-engine-pill is-cache';
          aiEnginePill.hidden = false;
        } else {
          aiEnginePill.hidden = true;
        }
      }

      document.getElementById('cd-category').textContent = report.category;
      document.getElementById('cd-meta').textContent = `Tiếp nhận: ${C.formatDateTime(
        report.createdAt
      )} · Độ tin cậy: ${report.confidenceScore}%${
        report.assignedCounselor ? ` · Phụ trách: @${report.assignedCounselor}` : ''
      }`;
      document.getElementById('cd-status-select').value = report.status;
      state.lastLoadedReportStatus = report.status;

      const claimBtn = document.getElementById('btn-claim-case');
      if (claimBtn) {
        const isMine =
          report.assignedCounselor &&
          String(report.assignedCounselor) === String(state.user?.username);
        claimBtn.disabled = Boolean(isMine);
        const span = claimBtn.querySelector('span');
        if (span) span.textContent = isMine ? 'Bạn đang phụ trách' : 'Nhận xử lý ca';
      }

      const isSuperAdmin = state.user?.role === 'SUPER_ADMIN';
      const assignGroup = document.getElementById('cd-assign-group');
      if (assignGroup) {
        assignGroup.hidden = !isSuperAdmin;
        if (isSuperAdmin) populateAssigneeSelect(report.assignedCounselor || '');
      }

      const lockBtn = document.getElementById('btn-toggle-chat-lock');
      const lockLabel = document.getElementById('cd-chat-lock-label');
      if (lockBtn) {
        lockBtn.hidden = !isSuperAdmin;
        if (lockLabel) {
          lockLabel.textContent = report.isChatLocked ? 'Mở khóa trò chuyện' : 'Khóa trò chuyện';
        }
      }

      const proposeDeleteBtn = document.getElementById('btn-propose-delete-case');
      if (proposeDeleteBtn) {
        proposeDeleteBtn.hidden = isSuperAdmin || Boolean(report.deleteProposed);
      }

      const adminSoftDeleteBtn = document.getElementById('btn-admin-soft-delete');
      if (adminSoftDeleteBtn) {
        adminSoftDeleteBtn.hidden = !isSuperAdmin;
      }

      const statusHistList = document.getElementById('cd-status-history-list');
      if (statusHistList) {
        statusHistList.textContent = '';
        const sHist = Array.isArray(report.statusHistory) ? report.statusHistory : [];
        if (sHist.length === 0) {
          const li = document.createElement('li');
          li.textContent = 'Chưa có lịch sử chuyển trạng thái bổ sung.';
          statusHistList.appendChild(li);
        } else {
          for (const entry of sHist.slice().reverse()) {
            const li = document.createElement('li');
            const fromLbl = entry.from ? C.STATUS_META[entry.from]?.label || entry.from : 'Khởi tạo';
            const toLbl = C.STATUS_META[entry.to]?.label || entry.to;
            li.textContent = `${fromLbl} → ${toLbl} · ${entry.changedBy || 'Hệ thống'}${
              entry.reason ? ` (${entry.reason})` : ''
            } · ${C.formatDateTime(entry.at)}`;
            statusHistList.appendChild(li);
          }
        }
      }

      const riskSelect = document.getElementById('cd-risk-select');
      if (riskSelect) riskSelect.value = String(report.riskLevel || 1);
      renderCaseTags(state.selectedReportTags);
      renderRiskHistory(report.riskHistory);
      renderInternalNotes(report.internalNotes);

      document.getElementById('cd-reported-text').textContent =
        report.textContent ||
        (report.evidenceImage
          ? '(Học sinh chỉ gửi ảnh chụp màn hình)'
          : report.studentNote || '(Học sinh chỉ gửi lời nhắn ẩn danh bên dưới)');

      const ocrWrap = document.getElementById('cd-ocr-wrap');
      const ocrPre = document.getElementById('cd-ocr-text');
      if (ocrWrap && ocrPre && report.ocrText) {
        ocrPre.textContent = report.ocrText;
        ocrWrap.hidden = false;
      } else if (ocrWrap) {
        ocrWrap.hidden = true;
      }

      const evWrap = document.getElementById('cd-evidence-wrap');
      const evImg = document.getElementById('cd-evidence-img');
      if (report.evidenceImage) {
        if (evImg.getAttribute('src') !== report.evidenceImage) {
          evImg.src = report.evidenceImage;
        }
        evWrap.hidden = false;
      } else {
        if (evImg.getAttribute('src')) evImg.removeAttribute('src');
        evWrap.hidden = true;
      }

      const forensicsWrap = document.getElementById('cd-forensics-wrap');
      const forensicsScorePill = document.getElementById('cd-forensics-score-pill');
      const forensicsWarning = document.getElementById('cd-forensics-warning');
      const forensicsReasonsEl = document.getElementById('cd-forensics-reasons');
      if (forensicsWrap) {
        const reasons = Array.isArray(report.forensicsReasons)
          ? report.forensicsReasons.filter((r) => typeof r === 'string' && r.trim())
          : [];
        const hasForensics = Boolean(
          report.evidenceImage || report.hasImage || report.suspectedAiOrEdited || reasons.length > 0
        );
        if (hasForensics) {
          const authScore = Number.isFinite(Number(report.authenticityScore))
            ? Math.max(0, Math.min(100, Math.round(Number(report.authenticityScore))))
            : 100;
          const isSuspected = Boolean(report.suspectedAiOrEdited);
          forensicsWrap.classList.toggle('is-suspected', isSuspected);

          if (forensicsScorePill) {
            const pillClass = isSuspected ? 'is-warning' : authScore >= 80 ? 'is-verified' : 'is-caution';
            forensicsScorePill.className = `forensics-score-pill ${pillClass}`;
            forensicsScorePill.textContent = isSuspected
              ? `Nghi ngờ AI/Chỉnh sửa · ${authScore}/100`
              : `Độ xác thực: ${authScore}/100`;
          }
          if (forensicsWarning) {
            forensicsWarning.hidden = !isSuspected;
          }
          if (forensicsReasonsEl) {
            forensicsReasonsEl.textContent = '';
            if (reasons.length > 0) {
              for (const reason of reasons) {
                const li = document.createElement('li');
                li.textContent = formatForensicsReason(reason);
                forensicsReasonsEl.appendChild(li);
              }
            } else {
              const li = document.createElement('li');
              li.textContent = isSuspected
                ? 'Phát hiện bất thường trong thông tin gốc hoặc cấu trúc hình ảnh.'
                : 'Không phát hiện dấu hiệu tạo giả hoặc chỉnh sửa bất thường.';
              forensicsReasonsEl.appendChild(li);
            }
            forensicsReasonsEl.hidden = false;
          }
          forensicsWrap.hidden = false;
        } else {
          forensicsWrap.hidden = true;
          forensicsWrap.classList.remove('is-suspected');
        }
      }

      document.getElementById('cd-excerpt').textContent =
        report.evidenceExcerpt || 'Không có trích đoạn riêng.';
      document.getElementById('cd-signals').textContent = report.detectedSignals;
      document.getElementById('cd-legal-impact').textContent =
        report.legalPsychImpact || 'Theo dõi theo quy tắc ứng xử học đường & Luật An ninh mạng.';
      document.getElementById('cd-first-aid').textContent = report.psychologicalFirstAid;

      document.getElementById('counselor-detail-empty').hidden = true;
      document.getElementById('counselor-detail-content').hidden = false;

      const msgListEl = document.getElementById('counselor-messages-list');
      const nextMsgSig = C.buildMessagesSignature(currentCaseCode, messages);
      if (nextMsgSig !== state.lastDetailMessagesSig) {
        state.lastDetailMessagesSig = nextMsgSig;
        C.renderMessagesThread(msgListEl, messages, 'COUNSELOR');
      }

      if (scrollOnMobile && window.innerWidth < 960) {
        document.getElementById('counselor-detail-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    } catch (err) {
      if (err.code === 'MUST_CHANGE_PASSWORD') {
        openChangePasswordModal(true);
      } else if (err.status === 401 || err.status === 403) {
        handleLogout(false);
        C.showToast(err.message, 'error');
      } else if (reqSeq === state.detailRequestSeq) {
        C.showToast(err.message, 'error');
      }
    }
  }

  async function refreshDashboard({ preserveQueueScroll = false } = {}) {
    if (!state.user || state.user.mustChangePassword) return false;
    const dashSeq = ++state.dashboardRequestSeq;
    const expSeqAtStart = state.explicitDetailSeq;
    try {
      const params = new URLSearchParams();
      if (state.filterStatus) params.set('status', state.filterStatus);
      if (state.filterRisk) params.set('riskLevel', state.filterRisk);
      const qs = params.toString() ? `?${params.toString()}` : '';

      const data = await C.apiFetch(`/api/counselor/dashboard${qs}`);
      if (dashSeq !== state.dashboardRequestSeq || !state.user) return false;
      const analytics = data.analytics;
      const reports = data.reports || data.tickets || [];

      const prevUrgent = state.lastUrgentCount;
      const nextUrgent = Number(analytics.urgentActiveCount || 0);
      if (prevUrgent !== null && nextUrgent > prevUrgent) {
        playUrgentAlertSound();
      }
      state.lastUrgentCount = nextUrgent;

      state.lastAnalytics = analytics;
      state.lastReports = reports;

      document.getElementById('tab-reports-count').textContent = String(analytics.activeTotal ?? analytics.total ?? 0);
      document.getElementById('kpi-total').textContent = String(analytics.total || 0);
      document.getElementById('kpi-urgent').textContent = String(analytics.urgentActiveCount || 0);
      const pendingCount = Number(analytics.byStatus?.NEW || 0) + Number(analytics.byStatus?.IN_PROGRESS || 0) + Number(analytics.byStatus?.WAITING_STUDENT || 0);
      const resolvedCount = Number(analytics.byStatus?.RESOLVED || 0) + Number(analytics.byStatus?.SEALED_ARCHIVE || 0);
      document.getElementById('kpi-pending').textContent = String(pendingCount);
      document.getElementById('kpi-resolved').textContent = String(resolvedCount);

      const resolvedRateEl = document.getElementById('health-resolved-rate');
      if (resolvedRateEl) resolvedRateEl.textContent = `${Number(analytics.resolvedRatePct || 0)}%`;
      const avgRespEl = document.getElementById('health-avg-response');
      if (avgRespEl) {
        avgRespEl.textContent =
          analytics.avgResponseMinutes != null ? `${analytics.avgResponseMinutes} phút` : '0 phút';
      }

      updateUrgentBanner(analytics.urgentActiveCount, reports);
      renderCharts(analytics);
      renderTriageQueue(getFilteredReports(), { preserveScroll: preserveQueueScroll });

      if (state.selectedCaseCode && expSeqAtStart === state.explicitDetailSeq) {
        const stillExists = reports.some((r) => r.caseCode === state.selectedCaseCode);
        if (stillExists) {
          await loadReportDetail(state.selectedCaseCode, false);
        } else {
          state.selectedCaseCode = null;
          state.selectedReport = null;
          state.selectedReportTags = [];
          state.lastDetailMessagesSig = '';
          state.lastLoadedReportStatus = null;
          document.getElementById('counselor-detail-empty').hidden = false;
          document.getElementById('counselor-detail-content').hidden = true;
        }
      }
      return true;
    } catch (err) {
      if (err.code === 'MUST_CHANGE_PASSWORD') {
        openChangePasswordModal(true);
      } else if (err.status === 401 || err.status === 403) {
        handleLogout(false);
        C.showToast(err.message, 'error');
      } else if (dashSeq === state.dashboardRequestSeq) {
        C.showToast(err.message, 'error');
      }
      return false;
    }
  }

  // ==================== REAL-TIME SSE ALERTS ====================
  function connectAlertStream() {
    disconnectAlertStream();
    if (!state.user || state.user.mustChangePassword || typeof window.EventSource !== 'function') {
      return;
    }

    const es = new window.EventSource('/api/counselor/alerts/stream');
    state.alertEventSource = es;
    const badge = document.getElementById('realtime-status-badge');

    es.addEventListener('connected', () => {
      if (badge) badge.textContent = 'Đang cập nhật tự động';
    });

    es.addEventListener('urgent_report', (e) => {
      let payload = {};
      try {
        payload = JSON.parse(e.data || '{}');
      } catch {
        payload = {};
      }
      playUrgentAlertSound();
      C.showToast(`BÁO ĐỘNG ĐỎ (Mức 3): Hồ sơ mới ${payload.caseCode || ''} cần xử lý ngay!`, 'error');
      C.announceSR(`Báo động đỏ mức 3: hồ sơ mới ${payload.caseCode || ''}`);
      refreshDashboard({ preserveQueueScroll: true });
    });

    es.addEventListener('security_alert', (e) => {
      let payload = {};
      try {
        payload = JSON.parse(e.data || '{}');
      } catch {
        payload = {};
      }
      C.showToast(
        payload.message ||
          `Cảnh báo bảo mật: Tài khoản @${payload.username || ''} bị tạm khóa do đăng nhập sai nhiều lần.`,
        'error'
      );
      if (state.activeTab === 'audit' && state.user?.role === 'SUPER_ADMIN') {
        loadAuditLogs(1);
      }
    });

    const onChangeEvent = () => {
      refreshDashboard({ preserveQueueScroll: true });
    };
    es.addEventListener('new_report', onChangeEvent);
    es.addEventListener('student_message', onChangeEvent);
    es.addEventListener('counselor_message', onChangeEvent);
    es.addEventListener('status_changed', onChangeEvent);
    es.addEventListener('case_updated', onChangeEvent);
    es.addEventListener('case_reopened', (e) => {
      let payload = {};
      try {
        payload = JSON.parse(e.data || '{}');
      } catch {
        payload = {};
      }
      C.showToast(`Hồ sơ ${payload.caseCode || ''} vừa được học sinh mở lại (cần hỗ trợ thêm)!`, 'error');
      refreshDashboard({ preserveQueueScroll: true });
    });
    es.addEventListener('case_sealed', () => {
      refreshDashboard({ preserveQueueScroll: true });
      if (state.activeTab === 'vault' && state.user?.role === 'SUPER_ADMIN') {
        loadVaultCases();
      }
      if (state.activeTab === 'leaderboard') {
        loadLeaderboard();
      }
    });
    es.addEventListener('account_revoked', () => {
      handleLogout(false);
      C.showToast('Phiên làm việc của bạn đã bị thu hồi.', 'error');
    });

    es.onerror = () => {
      if (badge) badge.textContent = 'Đang kết nối lại...';
    };

    if (!state.pollTimerId) {
      state.pollTimerId = window.setInterval(() => {
        if (state.user && !state.user.mustChangePassword) {
          refreshDashboard({ preserveQueueScroll: true });
        }
      }, 20000);
    }
  }

  function disconnectAlertStream() {
    if (state.alertEventSource) {
      state.alertEventSource.close();
      state.alertEventSource = null;
    }
    if (state.pollTimerId) {
      window.clearInterval(state.pollTimerId);
      state.pollTimerId = null;
    }
  }

  // ==================== EXPORT CSV & PRINT ====================
  function csvEscapeCell(value) {
    let str = String(value == null ? '' : value).replace(/\r?\n/g, ' ').trim();
    if (/^[=+\-@\t\r]/.test(str)) str = `'${str}`;
    return `"${str.replace(/"/g, '""')}"`;
  }

  function exportCsv() {
    const reports = state.lastReports || [];
    if (reports.length === 0) {
      C.showToast('Chưa có hồ sơ nào để xuất CSV.', 'default');
      return;
    }

    const headers = [
      'Ma_Ho_So',
      'Muc_Do_Rui_Ro',
      'Khan_Cap',
      'Phan_Loai',
      'Khoi_Lop',
      'Trang_Thai',
      'Phu_Trach',
      'The_Phan_Loai',
      'Trung_Lap',
      'Diem_Xac_Thuc_Anh',
      'Nghi_Ngo_AI_Chinh_Sua',
      'Van_Ban_Tu_Anh',
      'Dau_Hieu_Canh_Bao',
      'Thoi_Gian_Tao',
    ];

    const rows = reports.map((r) => {
      const hasForensics = Boolean(
        r.hasImage ||
          r.suspectedAiOrEdited ||
          (Number.isFinite(Number(r.authenticityScore)) && Number(r.authenticityScore) < 100)
      );
      const authScoreCell = hasForensics
        ? Number.isFinite(Number(r.authenticityScore))
          ? Math.round(Number(r.authenticityScore))
          : 100
        : 'Khong_co_anh';
      const suspectedCell = r.suspectedAiOrEdited ? 'CO' : 'KHONG';
      return [
        r.caseCode,
        C.RISK_META[r.riskLevel]?.shortLabel || r.riskLevel,
        r.riskLevel === 3 ? 'CO' : 'KHONG',
        r.category,
        C.GRADE_META[r.gradeLevel] || 'Ẩn danh',
        C.STATUS_META[r.status]?.label || r.status,
        r.assignedCounselor || 'Chua_phan_cong',
        Array.isArray(r.tags) ? r.tags.join('; ') : '',
        r.isDuplicate ? `Trung ${r.duplicateOfCaseCode || ''}` : 'Khong',
        authScoreCell,
        suspectedCell,
        r.ocrText || '',
        r.detectedSignals || '',
        C.formatDateTime(r.createdAt),
      ]
        .map(csvEscapeCell)
        .join(',');
    });

    const csvContent = `\uFEFF${headers.join(',')}\r\n${rows.join('\r\n')}`;
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `safeschool-bao-cao-an-danh-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    C.showToast(`Đã xuất ${reports.length} hồ sơ ra file CSV.`, 'success');
  }

  function printReport() {
    const container = document.getElementById('print-report-summary');
    if (container) {
      container.textContent = '';
      const header = document.createElement('div');
      header.className = 'print-report-header';
      const title = document.createElement('h2');
      title.textContent = 'BÁO CÁO TỔNG HỢP AN TOÀN MẠNG HỌC ĐƯỜNG (ẨN DANH 100%)';
      const subtitle = document.createElement('p');
      subtitle.textContent = `Trường THPT Tôn Đức Thắng, xã Tà Lài, Thành phố Đồng Nai · Ngày lập: ${C.formatDateTime(
        new Date().toISOString()
      )}`;
      header.append(title, subtitle);
      container.appendChild(header);

      const reports = state.lastReports || [];
      if (reports.length === 0) {
        const emptyP = document.createElement('p');
        emptyP.textContent = 'Hiện chưa có hồ sơ thực tế nào trong hệ thống.';
        container.appendChild(emptyP);
      } else {
        const table = document.createElement('table');
        table.className = 'print-report-table';
        const thead = document.createElement('thead');
        const headRow = document.createElement('tr');
        for (const col of [
          'Mã hồ sơ',
          'Mức độ',
          'Phân loại',
          'Khối',
          'Trạng thái',
          'Điểm xác thực ảnh',
          'Nghi ngờ AI/Chỉnh sửa',
          'Dấu hiệu & Trích đoạn',
          'Thời gian',
        ]) {
          const th = document.createElement('th');
          th.textContent = col;
          headRow.appendChild(th);
        }
        thead.appendChild(headRow);
        table.appendChild(thead);

        const tbody = document.createElement('tbody');
        for (const r of reports) {
          const tr = document.createElement('tr');
          const hasForensics = Boolean(
            r.hasImage ||
              r.suspectedAiOrEdited ||
              (Number.isFinite(Number(r.authenticityScore)) && Number(r.authenticityScore) < 100)
          );
          const authScoreText = hasForensics
            ? `${
                Number.isFinite(Number(r.authenticityScore))
                  ? Math.round(Number(r.authenticityScore))
                  : 100
              }/100`
            : 'Không có ảnh';
          const suspectedText = r.suspectedAiOrEdited ? 'Có' : 'Không';
          const cells = [
            r.caseCode,
            C.RISK_META[r.riskLevel]?.shortLabel || r.riskLevel,
            r.category,
            C.GRADE_META[r.gradeLevel] || 'Ẩn danh',
            C.STATUS_META[r.status]?.label || r.status,
            authScoreText,
            suspectedText,
            r.evidenceExcerpt ? `"${r.evidenceExcerpt}" — ${r.detectedSignals}` : r.detectedSignals,
            C.formatDateTime(r.createdAt),
          ];
          for (const val of cells) {
            const td = document.createElement('td');
            td.textContent = String(val || '');
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        container.appendChild(table);
      }
    }
    window.print();
  }

  // ==================== SUPER_ADMIN AUDIT LOGS & SYSTEM HEALTH ====================
  const AUDIT_ACTION_LABELS = {
    LOGIN: 'Đăng nhập',
    LOGIN_FAILED: 'Đăng nhập thất bại',
    LOGIN_LOCKED_ALERT: 'Cảnh báo tạm khóa tài khoản',
    CHANGE_PASSWORD: 'Đổi mật khẩu',
    FORCE_LOGOUT: 'Đăng xuất mọi thiết bị',
    VIEW_CASE: 'Xem hồ sơ',
    CLAIM_CASE: 'Nhận xử lý hồ sơ',
    ASSIGN_CASE: 'Phân công xử lý',
    UPDATE_STATUS: 'Cập nhật trạng thái',
    COUNSELOR_MESSAGE: 'Gửi phản hồi cho học sinh',
    ADD_INTERNAL_NOTE: 'Thêm ghi chú nội bộ',
    CHANGE_RISK_LEVEL: 'Điều chỉnh mức độ rủi ro',
    UPDATE_TAGS: 'Cập nhật thẻ phân loại',
    LOCK_CASE: 'Khóa trò chuyện',
    UNLOCK_CASE: 'Mở khóa trò chuyện',
    STUDENT_REOPEN_CASE: 'Học sinh mở lại hồ sơ',
    STUDENT_RATED_SEAL: 'Học sinh đánh giá & đóng hồ sơ',
    STUDENT_DELETED_SEAL: 'Học sinh yêu cầu xóa hồ sơ',
    PROPOSE_DELETE_CASE: 'Đề xuất xóa (tin rác)',
    ADMIN_SOFT_DELETE_CASE: 'Ẩn & niêm phong hồ sơ',
    UNSEAL_EVIDENCE_VIEW: 'Mở xem hồ sơ niêm phong',
    UNSEAL_EVIDENCE_DENIED: 'Từ chối mở xem hồ sơ niêm phong',
    EXPORT_REPORT: 'Xuất báo cáo',
    CREATE_USER: 'Tạo tài khoản',
    UPDATE_USER: 'Cập nhật tài khoản',
    RESET_PASSWORD: 'Cấp lại mật khẩu',
    DELETE_USER: 'Xóa tài khoản',
  };

  const ROLE_DISPLAY_LABELS = {
    SUPER_ADMIN: 'Tổ trưởng',
    COUNSELOR: 'Tư vấn viên',
    SYSTEM: 'Hệ thống',
  };

  const AUDIT_REASON_LABELS = {
    STUDENT_RATED_AND_CLOSED: 'Học sinh đánh giá & đóng hồ sơ',
    STUDENT_DELETED: 'Học sinh yêu cầu xóa hồ sơ',
    UNKNOWN_USER: 'Tài khoản không tồn tại',
    ACCOUNT_DISABLED: 'Tài khoản đang bị khóa',
    WRONG_PASSWORD: 'Sai mật khẩu xác thực',
  };

  function formatForensicsReason(rawReason) {
    const text = String(rawReason || '').trim();
    if (/png metadata chunk/i.test(text)) {
      return 'Phát hiện thông tin gốc bất thường đặc trưng ảnh do AI tạo.';
    }
    if (/chunk\s*'parameters'/i.test(text)) {
      return 'Phát hiện dấu hiệu ảnh được tạo bằng công cụ AI.';
    }
    return text.replace(/siêu dữ liệu/gi, 'thông tin gốc');
  }

  function formatAuditMetadata(meta) {
    if (!meta || typeof meta !== 'object') return '';
    const parts = [];
    if (meta.status) parts.push(`Trạng thái: ${C.STATUS_META[meta.status]?.label || meta.status}`);
    if (meta.riskLevel) parts.push(`Mức ${meta.riskLevel}`);
    if (meta.rating) parts.push(`Đánh giá: ${meta.rating} sao`);
    if (meta.role) parts.push(`Vai trò: ${ROLE_DISPLAY_LABELS[meta.role] || meta.role}`);
    if (typeof meta.isChatLocked === 'boolean') {
      parts.push(meta.isChatLocked ? 'Đã khóa trò chuyện' : 'Đã mở khóa trò chuyện');
    }
    if (meta.sealedReason) {
      parts.push(AUDIT_REASON_LABELS[meta.sealedReason] || meta.sealedReason);
    }
    if (meta.reason) {
      parts.push(`Lý do: ${AUDIT_REASON_LABELS[meta.reason] || meta.reason}`);
    }
    if (Array.isArray(meta.tags) && meta.tags.length > 0) {
      parts.push(`Thẻ: ${meta.tags.join(', ')}`);
    }
    if (typeof meta.failedAttempts === 'number') {
      parts.push(`Số lần sai: ${meta.failedAttempts}`);
    }
    if (meta.locked) parts.push('Đã tạm khóa');
    if (meta.lockedUntil) parts.push(`Khóa đến: ${C.formatDateTime(meta.lockedUntil)}`);
    if (meta.mustChangePassword) parts.push('Cần đổi mật khẩu');
    if (typeof meta.integrityValid === 'boolean') {
      parts.push(meta.integrityValid ? 'Nguyên vẹn' : 'Cảnh báo thay đổi');
    }
    if (meta.format) parts.push(`Định dạng: ${String(meta.format).toUpperCase()}`);
    if (typeof meta.exportedCasesCount === 'number') {
      parts.push(`${meta.exportedCasesCount} hồ sơ`);
    }
    return parts.join(' · ');
  }

  async function loadAuditLogs(page = 1) {
    if (!state.user || state.user.role !== 'SUPER_ADMIN') return;
    const listEl = document.getElementById('audit-logs-list');
    const pageInfo = document.getElementById('audit-page-info');
    const prevBtn = document.getElementById('btn-audit-prev');
    const nextBtn = document.getElementById('btn-audit-next');
    if (!listEl) return;

    const params = new URLSearchParams();
    const action = document.getElementById('audit-action-filter')?.value || '';
    const actor = document.getElementById('audit-actor-filter')?.value.trim() || '';
    const caseCode = document.getElementById('audit-case-filter')?.value.trim().toUpperCase() || '';
    if (action) params.set('action', action);
    if (actor) params.set('actorUsername', actor);
    if (caseCode) params.set('targetCaseCode', caseCode);
    params.set('page', String(page));
    params.set('limit', '25');

    try {
      const data = await C.apiFetch(`/api/admin/audit-logs?${params.toString()}`);
      const logs = data.logs || [];
      state.auditPage = Number(data.page || page);
      state.auditTotalPages = Math.max(1, Number(data.totalPages || 1));

      if (pageInfo) {
        pageInfo.textContent = `Trang ${state.auditPage} / ${state.auditTotalPages} (${data.total || logs.length} bản ghi)`;
      }
      if (prevBtn) prevBtn.disabled = state.auditPage <= 1;
      if (nextBtn) nextBtn.disabled = state.auditPage >= state.auditTotalPages;

      listEl.textContent = '';
      if (logs.length === 0) {
        const p = document.createElement('p');
        p.className = 'empty-state compact';
        p.textContent = 'Không có nhật ký hoạt động nào khớp bộ lọc.';
        listEl.appendChild(p);
        return;
      }

      for (const entry of logs) {
        const row = document.createElement('div');
        row.className = 'audit-log-row';

        const left = document.createElement('div');
        left.className = 'audit-log-main';

        const top = document.createElement('div');
        top.className = 'audit-log-top';

        const badge = document.createElement('span');
        badge.className = `audit-action-badge${
          String(entry.action || '').includes('LOCK') || String(entry.action || '').includes('FAILED')
            ? ' is-alert'
            : ''
        }`;
        badge.textContent = AUDIT_ACTION_LABELS[entry.action] || entry.action;

        const actorEl = document.createElement('strong');
        const actorRoleLabel = ROLE_DISPLAY_LABELS[entry.actorRole] || 'Hệ thống';
        actorEl.textContent = `@${entry.actorUsername || 'he-thong'} (${actorRoleLabel})`;

        top.append(badge, actorEl);

        if (entry.targetCaseCode) {
          const targetCode = document.createElement('code');
          targetCode.className = 'ticket-code-pill';
          targetCode.textContent = entry.targetCaseCode;
          top.appendChild(targetCode);
        } else if (entry.targetUsername) {
          const targetUser = document.createElement('code');
          targetUser.className = 'ticket-code-pill';
          targetUser.textContent = `@${entry.targetUsername}`;
          top.appendChild(targetUser);
        }

        const metaText = formatAuditMetadata(entry.metadata);
        const sub = document.createElement('div');
        sub.className = 'audit-log-meta';
        sub.textContent = `${C.formatDateTime(entry.createdAt)}${metaText ? ` · ${metaText}` : ''}`;

        left.append(top, sub);
        row.appendChild(left);
        listEl.appendChild(row);
      }
    } catch (err) {
      if (err.code === 'MUST_CHANGE_PASSWORD') {
        openChangePasswordModal(true);
      } else {
        C.showToast(err.message, 'error');
      }
    }
  }

  async function loadSystemHealth() {
    if (!state.user || state.user.role !== 'SUPER_ADMIN') return;
    try {
      const data = await C.apiFetch('/api/admin/system-health');

      const mongoEl = document.getElementById('health-mongo-status');
      if (mongoEl) {
        mongoEl.textContent = data.mongodb?.connected
          ? 'Đang hoạt động ổn định'
          : 'Đang dùng bộ nhớ tạm';
      }

      const rustEl = document.getElementById('health-rust-status');
      if (rustEl) {
        rustEl.textContent = data.nativeCore?.loaded
          ? 'Đang hoạt động tối ưu'
          : 'Đang chạy chế độ tiêu chuẩn';
      }

      const guardWrap = document.getElementById('health-guard-counters');
      if (guardWrap) {
        guardWrap.textContent = '';
        const stats = data.localGuard || {};
        const items = [
          { label: 'Chặn tin rác / gửi lặp', value: Number(stats.blockedSpam || 0) },
          { label: 'Chặn nội dung vô nghĩa', value: Number(stats.blockedGibberish || 0) },
          { label: 'Chặn nội dung không phù hợp', value: Number(stats.blockedPromptInjection || 0) },
          { label: 'Chặn ảnh mờ / không hợp lệ', value: Number(stats.blockedImageGate || 0) },
          { label: 'Chặn thử mật khẩu sai nhiều lần', value: Number(stats.blockedBruteForce || 0) },
        ];
        for (const it of items) {
          const card = document.createElement('div');
          card.className = 'guard-counter-chip';
          const lbl = document.createElement('span');
          lbl.textContent = it.label;
          const val = document.createElement('strong');
          val.className = 'tabular-nums';
          val.textContent = String(it.value);
          card.append(lbl, val);
          guardWrap.appendChild(card);
        }
      }

      const keysWrap = document.getElementById('health-gemini-keys');
      if (keysWrap) {
        keysWrap.textContent = '';
        const keys = data.geminiKeys?.keys || [];
        if (keys.length === 0) {
          const p = document.createElement('p');
          p.className = 'field-hint';
          p.textContent = 'Chưa thiết lập khóa kết nối (đang dùng chế độ hỗ trợ sẵn có).';
          keysWrap.appendChild(p);
        } else {
          keys.forEach((k, idx) => {
            const row = document.createElement('div');
            row.className = 'gemini-key-row';
            const code = document.createElement('code');
            code.textContent = `Kênh hỗ trợ #${idx + 1}`;
            const status = document.createElement('span');
            const isActive = k.status === 'active';
            status.className = `status-pill ${isActive ? 'status-resolved' : 'status-new'}`;
            status.textContent = isActive
              ? 'Sẵn sàng'
              : `Tạm nghỉ (${k.cooldownRemainingSec || 0}s)`;
            const stats = document.createElement('span');
            stats.className = 'field-hint tabular-nums';
            stats.textContent = `Dùng: ${k.uses || 0} · Lỗi: ${k.failures || 0}`;
            row.append(code, status, stats);
            keysWrap.appendChild(row);
          });
        }
      }

      if (state.lastAnalytics) {
        renderTrendsChart(state.lastAnalytics);
      }
    } catch (err) {
      if (err.code === 'MUST_CHANGE_PASSWORD') {
        openChangePasswordModal(true);
      } else {
        C.showToast(err.message, 'error');
      }
    }
  }

  async function downloadAggregateAnalytics(format) {
    try {
      const res = await fetch(`/api/admin/analytics/export?format=${encodeURIComponent(format)}`, {
        credentials: 'same-origin',
      });
      if (!res.ok) {
        let data = {};
        try {
          data = await res.json();
        } catch {
          data = {};
        }
        throw new Error(data.error || 'Hệ thống đang bận, bạn vui lòng thử lại sau ít giây nhé.');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `safeschool-thong-ke-an-danh-${new Date().toISOString().slice(0, 10)}.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      C.showToast(`Đã xuất báo cáo thống kê ẩn danh (${format.toUpperCase()}).`, 'success');
    } catch (err) {
      C.showToast(err.message, 'error');
    }
  }

  // ==================== SUPER_ADMIN USER MANAGEMENT (RBAC) ====================
  async function loadUsersList() {
    if (!state.user || state.user.role !== 'SUPER_ADMIN' || state.user.mustChangePassword) return;
    try {
      const data = await C.apiFetch('/api/admin/users');
      state.users = data.users || [];
      renderUsersList();
      if (state.selectedReport) {
        populateAssigneeSelect(state.selectedReport.assignedCounselor || '');
      }
    } catch (err) {
      C.showToast(err.message, 'error');
    }
  }

  function renderUsersList() {
    const wrap = document.getElementById('users-table-wrap');
    if (!wrap) return;
    wrap.textContent = '';

    if (state.users.length === 0) {
      const p = document.createElement('p');
      p.className = 'empty-state compact';
      p.textContent = 'Chưa có tài khoản tư vấn viên nào.';
      wrap.appendChild(p);
      return;
    }

    for (const u of state.users) {
      const card = document.createElement('div');
      card.className = `user-row-card${u.isActive ? '' : ' is-locked'}`;

      const info = document.createElement('div');
      info.className = 'user-row-info';

      const titleLine = document.createElement('div');
      titleLine.className = 'user-row-title';

      const nameStrong = document.createElement('strong');
      nameStrong.textContent = u.fullName;

      const userCode = document.createElement('code');
      userCode.className = 'ticket-code-pill';
      userCode.textContent = `@${u.username}`;

      const roleBadge = document.createElement('span');
      roleBadge.className = `role-badge ${u.role === 'SUPER_ADMIN' ? 'is-super' : 'is-counselor'}`;
      roleBadge.textContent = u.role === 'SUPER_ADMIN' ? 'Tổ trưởng' : 'Tư vấn viên';

      const statusBadge = document.createElement('span');
      statusBadge.className = `status-pill ${u.isActive ? 'status-resolved' : 'status-new'}`;
      statusBadge.textContent = u.isActive ? 'Đang hoạt động' : 'Đã khóa';

      titleLine.append(nameStrong, userCode, roleBadge, statusBadge);

      if (u.mustChangePassword) {
        const mustPwBadge = document.createElement('span');
        mustPwBadge.className = 'status-pill status-new';
        mustPwBadge.textContent = 'Bắt buộc đổi MK';
        titleLine.appendChild(mustPwBadge);
      }

      if (u.lockedUntil && new Date(u.lockedUntil).getTime() > Date.now()) {
        const tempLockBadge = document.createElement('span');
        tempLockBadge.className = 'risk-pill risk-level-3';
        tempLockBadge.textContent = 'Tạm khóa do nhập sai nhiều lần';
        titleLine.appendChild(tempLockBadge);
      }

      const metaLine = document.createElement('div');
      metaLine.className = 'user-row-meta';
      metaLine.textContent = `Tạo bởi: ${u.createdBy || 'Hệ thống'} · Đăng nhập gần nhất: ${
        u.lastLogin ? C.formatDateTime(u.lastLogin) : 'Chưa từng đăng nhập'
      }`;

      info.append(titleLine, metaLine);

      const actions = document.createElement('div');
      actions.className = 'user-row-actions';

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn btn-secondary btn-sm';
      editBtn.textContent = 'Sửa';
      editBtn.addEventListener('click', () => openUserModal(u));

      const pwBtn = document.createElement('button');
      pwBtn.type = 'button';
      pwBtn.className = 'btn btn-secondary btn-sm';
      pwBtn.textContent = 'Đổi MK';
      pwBtn.addEventListener('click', () => openResetPwModal(u));

      const isSelf = String(u.id) === String(state.user?.id);

      const forceLogoutBtn = document.createElement('button');
      forceLogoutBtn.type = 'button';
      forceLogoutBtn.className = 'btn btn-secondary btn-sm';
      forceLogoutBtn.textContent = 'Đăng xuất mọi thiết bị';
      forceLogoutBtn.disabled = isSelf;
      forceLogoutBtn.addEventListener('click', async () => {
        try {
          await C.apiFetch(`/api/admin/users/${encodeURIComponent(u.id)}/force-logout`, {
            method: 'POST',
          });
          C.showToast(`Đã thu hồi toàn bộ phiên đăng nhập của @${u.username}.`, 'success');
          await loadUsersList();
        } catch (err) {
          C.showToast(err.message, 'error');
        }
      });

      const lockBtn = document.createElement('button');
      lockBtn.type = 'button';
      lockBtn.className = 'btn btn-secondary btn-sm';
      lockBtn.textContent = u.isActive ? 'Khóa' : 'Mở khóa';
      lockBtn.disabled = isSelf;
      lockBtn.addEventListener('click', async () => {
        try {
          await C.apiFetch(`/api/admin/users/${encodeURIComponent(u.id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ isActive: !u.isActive }),
          });
          C.showToast(
            u.isActive ? `Đã khóa tài khoản @${u.username}.` : `Đã mở khóa tài khoản @${u.username}.`,
            'success'
          );
          await loadUsersList();
        } catch (err) {
          C.showToast(err.message, 'error');
        }
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-danger-outline btn-sm';
      delBtn.textContent = 'Xóa';
      delBtn.disabled = isSelf;
      delBtn.addEventListener('click', async () => {
        if (!window.confirm(`Xác nhận xóa tài khoản tư vấn viên @${u.username}?`)) return;
        try {
          await C.apiFetch(`/api/admin/users/${encodeURIComponent(u.id)}`, {
            method: 'DELETE',
          });
          C.showToast(`Đã xóa tài khoản @${u.username}.`, 'success');
          await loadUsersList();
        } catch (err) {
          C.showToast(err.message, 'error');
        }
      });

      actions.append(editBtn, pwBtn, forceLogoutBtn, lockBtn, delBtn);
      card.append(info, actions);
      wrap.appendChild(card);
    }
  }

  function openUserModal(existingUser = null) {
    const dialog = document.getElementById('user-form-dialog');
    const title = document.getElementById('user-dialog-title');
    const idInput = document.getElementById('uf-user-id');
    const usernameInput = document.getElementById('uf-username');
    const fullnameInput = document.getElementById('uf-fullname');
    const pwGroup = document.getElementById('uf-password-group');
    const pwInput = document.getElementById('uf-password');
    const roleSelect = document.getElementById('uf-role');
    const errEl = document.getElementById('uf-error');

    C.setInlineAlert(errEl, '');
    if (existingUser) {
      title.textContent = `Chỉnh sửa @${existingUser.username}`;
      idInput.value = existingUser.id;
      usernameInput.value = existingUser.username;
      usernameInput.disabled = true;
      fullnameInput.value = existingUser.fullName;
      pwGroup.hidden = true;
      pwInput.required = false;
      pwInput.value = '';
      roleSelect.value = existingUser.role;
    } else {
      title.textContent = 'Thêm tài khoản Tư vấn viên';
      idInput.value = '';
      usernameInput.value = '';
      usernameInput.disabled = false;
      fullnameInput.value = '';
      pwGroup.hidden = false;
      pwInput.required = true;
      pwInput.value = '';
      roleSelect.value = 'COUNSELOR';
    }
    dialog.showModal();
  }

  function openResetPwModal(targetUser) {
    const dialog = document.getElementById('reset-pw-dialog');
    document.getElementById('rp-user-id').value = targetUser.id;
    document.getElementById('rp-username-label').textContent = `@${targetUser.username} (${targetUser.fullName})`;
    document.getElementById('rp-new-password').value = '';
    C.setInlineAlert(document.getElementById('rp-error'), '');
    dialog.showModal();
  }

  // ==================== LEADERBOARD & EVIDENCE VAULT ====================
  async function loadLeaderboard() {
    if (!state.user || state.user.mustChangePassword) return;
    try {
      const data = await C.apiFetch(
        `/api/admin/leaderboard?timeframe=${encodeURIComponent(state.leaderboardTimeframe)}`
      );
      renderLeaderboard(data);
    } catch (err) {
      if (err.code === 'MUST_CHANGE_PASSWORD') {
        openChangePasswordModal(true);
      } else {
        C.showToast(err.message, 'error');
      }
    }
  }

  function renderLeaderboard(data) {
    const podiumEl = document.getElementById('lb-podium-grid');
    const tableWrap = document.getElementById('lb-table-wrap');
    const fbList = document.getElementById('lb-feedbacks-list');
    const scopeNote = document.getElementById('lb-scope-note');
    if (scopeNote) {
      scopeNote.textContent =
        state.user?.role === 'SUPER_ADMIN'
          ? 'Tổ trưởng xem toàn bộ góp ý ẩn danh để khen thưởng & hỗ trợ chuyên môn.'
          : 'Tư vấn viên xem bảng xếp hạng chung và góp ý ẩn danh dành riêng cho mình.';
    }

    const entries = Array.isArray(data?.leaderboard) ? data.leaderboard : [];
    const feedbacks = Array.isArray(data?.recentFeedbacks) ? data.recentFeedbacks : [];

    if (podiumEl) {
      podiumEl.textContent = '';
      for (const item of entries.slice(0, 3)) {
        const card = document.createElement('div');
        card.className = `lb-podium-card is-top-${item.rank}`;

        const badge = document.createElement('span');
        badge.className = 'lb-rank-badge';
        badge.textContent = `Hạng #${item.rank}`;

        const name = document.createElement('strong');
        name.textContent = `${item.fullName} (@${item.username})`;

        const metrics = document.createElement('div');
        metrics.className = 'lb-podium-metrics';
        metrics.textContent = `Điểm tổng hợp: ${item.bayesianScore.toFixed(2)}★ · TB: ${item.avgRating.toFixed(
          2
        )}★ (${item.feedbackCount} đánh giá) · ${item.resolvedCount} ca xong · Phản hồi TB: ${
          item.avgResponseMinutes
        } phút · Hài lòng ≥4★: ${item.satisfactionRatePct}%`;

        card.append(badge, name, metrics);
        podiumEl.appendChild(card);
      }
    }

    if (tableWrap) {
      tableWrap.textContent = '';
      if (entries.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'empty-state compact';
        empty.textContent = 'Chưa có dữ liệu xếp hạng trong khung thời gian đã chọn.';
        tableWrap.appendChild(empty);
      } else {
        const table = document.createElement('table');
        table.className = 'lb-table';
        const thead = document.createElement('thead');
        const trHead = document.createElement('tr');
        for (const col of [
          'Hạng',
          'Tư vấn viên',
          'Ca hoàn tất',
          'Đánh giá (TB ★)',
          'Điểm tổng hợp',
          'Phản hồi TB',
          'Hài lòng (≥4★)',
        ]) {
          const th = document.createElement('th');
          th.textContent = col;
          trHead.appendChild(th);
        }
        thead.appendChild(trHead);
        table.appendChild(thead);

        const tbody = document.createElement('tbody');
        for (const row of entries) {
          const tr = document.createElement('tr');
          if (row.rank <= 3) tr.className = `is-top-${row.rank}`;
          const cells = [
            `#${row.rank}`,
            `${row.fullName} (@${row.username})`,
            String(row.resolvedCount),
            row.feedbackCount > 0 ? `${row.avgRating.toFixed(2)}★ (${row.feedbackCount})` : 'Chưa có',
            row.feedbackCount > 0 ? row.bayesianScore.toFixed(3) : '—',
            `${row.avgResponseMinutes} phút`,
            `${row.satisfactionRatePct}%`,
          ];
          for (const txt of cells) {
            const td = document.createElement('td');
            td.textContent = txt;
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        tableWrap.appendChild(table);
      }
    }

    if (fbList) {
      fbList.textContent = '';
      if (feedbacks.length === 0) {
        const p = document.createElement('p');
        p.className = 'field-hint';
        p.textContent = 'Chưa có góp ý văn bản ẩn danh nào hiển thị trong phạm vi quyền của bạn.';
        fbList.appendChild(p);
      } else {
        for (const fb of feedbacks) {
          const item = document.createElement('div');
          item.className = 'lb-feedback-item';
          const top = document.createElement('div');
          top.className = 'lb-feedback-head';
          const left = document.createElement('strong');
          left.textContent = `${fb.caseCode} · ${fb.counselorName || 'Tổ tư vấn'} · ${fb.rating}★`;
          const right = document.createElement('span');
          right.className = 'field-hint';
          right.textContent = `Tốc độ ${fb.criteria?.speed || fb.rating}★ · Đồng cảm ${
            fb.criteria?.empathy || fb.rating
          }★ · Hữu ích ${fb.criteria?.helpfulness || fb.rating}★ · ${C.formatDateTime(fb.createdAt)}`;
          top.append(left, right);
          const body = document.createElement('p');
          body.className = 'lb-feedback-comment';
          body.textContent = fb.comment || '(Không kèm lời nhắn văn bản)';
          item.append(top, body);
          fbList.appendChild(item);
        }
      }
    }
  }

  async function loadVaultCases() {
    if (!state.user || state.user.role !== 'SUPER_ADMIN' || state.user.mustChangePassword) return;
    try {
      const data = await C.apiFetch('/api/admin/vault');
      renderVaultCases(data.cases || []);
    } catch (err) {
      C.showToast(err.message, 'error');
    }
  }

  function renderVaultCases(cases) {
    const wrap = document.getElementById('vault-cases-list');
    if (!wrap) return;
    wrap.textContent = '';
    if (!Array.isArray(cases) || cases.length === 0) {
      const p = document.createElement('p');
      p.className = 'empty-state compact';
      p.textContent = 'Chưa có hồ sơ nào trong Kho Niêm phong Bằng chứng.';
      wrap.appendChild(p);
      return;
    }

    for (const c of cases) {
      const card = document.createElement('div');
      card.className = 'vault-case-card';

      const info = document.createElement('div');
      info.className = 'vault-case-info';

      const titleLine = document.createElement('div');
      titleLine.className = 'user-row-title';
      const codeEl = document.createElement('code');
      codeEl.className = 'ticket-code-pill';
      codeEl.textContent = c.caseCode;
      const statusMeta = C.STATUS_META[c.status] || C.STATUS_META.SEALED_ARCHIVE;
      const stPill = document.createElement('span');
      stPill.className = `status-pill ${statusMeta.cls}`;
      stPill.textContent = statusMeta.label;
      const riskMeta = C.RISK_META[c.riskLevel] || C.RISK_META[1];
      const rPill = document.createElement('span');
      rPill.className = `risk-pill ${riskMeta.cls}`;
      rPill.textContent = riskMeta.shortLabel;
      titleLine.append(codeEl, stPill, rPill);

      const meta = document.createElement('p');
      meta.className = 'user-row-meta';
      meta.textContent = `${c.category || ''} · Niêm phong: ${C.formatDateTime(
        c.sealedAt
      )} · ${c.messageCount || 0} tin nhắn · Mã hồ sơ: ${
        c.isPublicLookupRevoked ? 'Đã hủy' : 'Còn hiệu lực'
      }${c.evidenceIntegrityHashPrefix ? ` · Mã đối chiếu: ${c.evidenceIntegrityHashPrefix}` : ''}`;

      info.append(titleLine, meta);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-secondary btn-sm';
      btn.textContent = 'Mở xem niêm phong';
      btn.addEventListener('click', () => openVaultUnsealDialog(c.caseCode));

      card.append(info, btn);
      wrap.appendChild(card);
    }
  }

  function openVaultUnsealDialog(caseCode) {
    const dialog = document.getElementById('vault-unseal-dialog');
    if (!dialog) return;
    document.getElementById('vunseal-case-code').value = caseCode;
    document.getElementById('vunseal-case-label').textContent = caseCode;
    document.getElementById('vunseal-password').value = '';
    document.getElementById('vunseal-reason').value = '';
    C.setInlineAlert(document.getElementById('vunseal-error'), '');
    const resWrap = document.getElementById('vunseal-result-wrap');
    if (resWrap) resWrap.hidden = true;
    dialog.showModal();
  }

  // ==================== AUTH & ADMIN TABS ====================
  function switchAdminTab(tabName) {
    const isSuper = state.user?.role === 'SUPER_ADMIN';
    if (tabName !== 'reports' && tabName !== 'leaderboard' && !isSuper) {
      tabName = 'reports';
    }
    state.activeTab = tabName;

    const tabs = {
      reports: {
        btn: document.getElementById('tab-admin-reports'),
        panel: document.getElementById('panel-admin-reports'),
      },
      leaderboard: {
        btn: document.getElementById('tab-admin-leaderboard'),
        panel: document.getElementById('panel-admin-leaderboard'),
      },
      vault: {
        btn: document.getElementById('tab-admin-vault'),
        panel: document.getElementById('panel-admin-vault'),
      },
      users: {
        btn: document.getElementById('tab-admin-users'),
        panel: document.getElementById('panel-admin-users'),
      },
      audit: {
        btn: document.getElementById('tab-admin-audit'),
        panel: document.getElementById('panel-admin-audit'),
      },
      health: {
        btn: document.getElementById('tab-admin-health'),
        panel: document.getElementById('panel-admin-health'),
      },
    };

    for (const [key, entry] of Object.entries(tabs)) {
      const selected = key === tabName;
      if (entry.btn) {
        entry.btn.classList.toggle('is-active', selected);
        entry.btn.setAttribute('aria-selected', String(selected));
      }
      if (entry.panel) {
        entry.panel.hidden = !selected;
      }
    }

    if (tabName === 'leaderboard') {
      loadLeaderboard();
    } else if (tabName === 'vault') {
      loadVaultCases();
    } else if (tabName === 'users') {
      loadUsersList();
    } else if (tabName === 'audit') {
      loadAuditLogs(1);
    } else if (tabName === 'health') {
      loadSystemHealth();
    }
  }

  function applyAuthenticatedView(user) {
    state.user = user;
    const loginGate = document.getElementById('admin-login-gate');
    const workspace = document.getElementById('admin-workspace');
    const userPill = document.getElementById('admin-user-pill');
    const userDisplay = document.getElementById('admin-user-display');
    const soundBtn = document.getElementById('btn-sound-toggle');
    const usersTab = document.getElementById('tab-admin-users');
    const usersPanel = document.getElementById('panel-admin-users');
    const vaultTab = document.getElementById('tab-admin-vault');
    const vaultPanel = document.getElementById('panel-admin-vault');
    const auditTab = document.getElementById('tab-admin-audit');
    const auditPanel = document.getElementById('panel-admin-audit');
    const healthTab = document.getElementById('tab-admin-health');
    const healthPanel = document.getElementById('panel-admin-health');

    const isLoggedIn = Boolean(user);
    const mustChangePw = Boolean(user && user.mustChangePassword);

    loginGate.hidden = isLoggedIn;
    workspace.hidden = !isLoggedIn || mustChangePw;
    if (userPill) userPill.hidden = !isLoggedIn;
    if (soundBtn) soundBtn.hidden = !isLoggedIn || mustChangePw;

    if (isLoggedIn) {
      resetIdleTimer(true);
      const roleShort = user.role === 'SUPER_ADMIN' ? 'Tổ trưởng' : 'Tư vấn viên';
      if (userDisplay) userDisplay.textContent = `${user.fullName} (${roleShort})`;

      if (mustChangePw) {
        disconnectAlertStream();
        openChangePasswordModal(true);
        return;
      }

      const isSuperAdmin = user.role === 'SUPER_ADMIN';
      if (vaultTab) vaultTab.hidden = !isSuperAdmin;
      if (usersTab) usersTab.hidden = !isSuperAdmin;
      if (auditTab) auditTab.hidden = !isSuperAdmin;
      if (healthTab) healthTab.hidden = !isSuperAdmin;
      if (!isSuperAdmin) {
        if (vaultPanel) vaultPanel.hidden = true;
        if (usersPanel) usersPanel.hidden = true;
        if (auditPanel) auditPanel.hidden = true;
        if (healthPanel) healthPanel.hidden = true;
      }

      const initialTab = window.location.pathname.includes('/leaderboard') ? 'leaderboard' : 'reports';
      switchAdminTab(initialTab);
      refreshDashboard();
      loadCounselorTemplates();
      if (isSuperAdmin) loadUsersList();
      connectAlertStream();
      C.refreshIcons();
    } else {
      clearIdleTimer();
      disconnectAlertStream();
      const forceDlg = document.getElementById('force-change-pw-dialog');
      if (forceDlg && forceDlg.open) forceDlg.close();
      if (vaultTab) vaultTab.hidden = true;
      if (vaultPanel) vaultPanel.hidden = true;
      if (usersTab) usersTab.hidden = true;
      if (usersPanel) usersPanel.hidden = true;
      if (auditTab) auditTab.hidden = true;
      if (auditPanel) auditPanel.hidden = true;
      if (healthTab) healthTab.hidden = true;
      if (healthPanel) healthPanel.hidden = true;
    }
  }

  async function handleLogout(notify = true) {
    clearIdleTimer();
    try {
      await C.apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // Clear client state even if request fails
    }
    state.selectedCaseCode = null;
    state.selectedReport = null;
    state.selectedReportTags = [];
    state.lastDetailMessagesSig = '';
    state.lastLoadedReportStatus = null;
    applyAuthenticatedView(null);
    if (notify) {
      C.showToast('Đã đăng xuất an toàn khỏi Cổng Tổ Tư vấn.', 'default');
    }
  }

  async function restoreSession() {
    try {
      const data = await C.apiFetch('/api/auth/me');
      if (data.user) {
        applyAuthenticatedView(data.user);
      }
    } catch {
      applyAuthenticatedView(null);
    }
  }

  function initAdminPortal() {
    const loginForm = document.getElementById('admin-login-form');
    const usernameInput = document.getElementById('login-username');
    const pwInput = document.getElementById('login-password');
    const loginErr = document.getElementById('login-error');
    const loginBtn = document.getElementById('btn-login-submit');
    const togglePwBtn = document.getElementById('btn-toggle-login-pw');

    togglePwBtn?.addEventListener('click', () => {
      pwInput.type = pwInput.type === 'password' ? 'text' : 'password';
    });

    loginForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      C.setInlineAlert(loginErr, '');
      unlockAudioContext();

      const username = usernameInput.value.trim();
      const password = pwInput.value;
      if (!username || !password) {
        C.setInlineAlert(loginErr, 'Vui lòng nhập đầy đủ tên đăng nhập và mật khẩu.');
        return;
      }

      loginBtn.disabled = true;
      try {
        const res = await C.apiFetch('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ username, password }),
        });
        pwInput.value = '';
        applyAuthenticatedView(res.user);
        C.showToast(`Xin chào ${res.user.fullName}!`, 'success');
      } catch (err) {
        C.setInlineAlert(loginErr, err.message);
      } finally {
        loginBtn.disabled = false;
      }
    });

    // Force / Self Change Password Modal
    const forcePwDialog = document.getElementById('force-change-pw-dialog');
    const forcePwForm = document.getElementById('force-change-pw-form');
    forcePwDialog?.addEventListener('cancel', (e) => {
      if (forcePwDialog.dataset.forced === '1') {
        e.preventDefault();
      }
    });
    document.getElementById('btn-fcp-close')?.addEventListener('click', () => {
      if (forcePwDialog?.dataset.forced !== '1') forcePwDialog.close();
    });
    document.getElementById('btn-fcp-logout')?.addEventListener('click', () => {
      forcePwDialog?.close();
      handleLogout(true);
    });
    document.getElementById('btn-open-self-pw')?.addEventListener('click', () => {
      openChangePasswordModal(false);
    });

    forcePwForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('fcp-error');
      const submitBtn = document.getElementById('btn-fcp-submit');
      const currentPw = document.getElementById('fcp-current-password')?.value || '';
      const newPw = document.getElementById('fcp-new-password').value;
      const confirmPw = document.getElementById('fcp-confirm-password').value;
      C.setInlineAlert(errEl, '');

      if (newPw !== confirmPw) {
        C.setInlineAlert(errEl, 'Mật khẩu nhập lại không khớp.');
        return;
      }

      submitBtn.disabled = true;
      try {
        const isForced = forcePwDialog?.dataset.forced === '1';
        const res = await C.apiFetch('/api/auth/change-password', {
          method: 'POST',
          body: JSON.stringify({
            ...(isForced ? {} : { currentPassword: currentPw }),
            newPassword: newPw,
          }),
        });
        forcePwDialog?.close();
        C.showToast('Đã cập nhật mật khẩu bảo mật thành công.', 'success');
        applyAuthenticatedView(res.user);
      } catch (err) {
        C.setInlineAlert(errEl, err.message);
      } finally {
        submitBtn.disabled = false;
      }
    });

    document.getElementById('tab-admin-reports')?.addEventListener('click', () => switchAdminTab('reports'));
    document.getElementById('tab-admin-leaderboard')?.addEventListener('click', () =>
      switchAdminTab('leaderboard')
    );
    document.getElementById('tab-admin-vault')?.addEventListener('click', () => switchAdminTab('vault'));
    document.getElementById('tab-admin-users')?.addEventListener('click', () => switchAdminTab('users'));
    document.getElementById('tab-admin-audit')?.addEventListener('click', () => switchAdminTab('audit'));
    document.getElementById('tab-admin-health')?.addEventListener('click', () => switchAdminTab('health'));

    for (const chip of document.querySelectorAll('#lb-timeframe-chips .filter-chip')) {
      chip.addEventListener('click', () => {
        for (const c of document.querySelectorAll('#lb-timeframe-chips .filter-chip')) {
          c.classList.remove('is-active');
        }
        chip.classList.add('is-active');
        state.leaderboardTimeframe = chip.getAttribute('data-timeframe') || 'all';
        loadLeaderboard();
      });
    }

    document.getElementById('btn-refresh-vault')?.addEventListener('click', loadVaultCases);

    const vaultUnsealForm = document.getElementById('vault-unseal-form');
    vaultUnsealForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const caseCode = document.getElementById('vunseal-case-code')?.value || '';
      const password = document.getElementById('vunseal-password')?.value || '';
      const reason = document.getElementById('vunseal-reason')?.value.trim() || '';
      const errEl = document.getElementById('vunseal-error');
      const submitBtn = document.getElementById('btn-vunseal-submit');
      const resWrap = document.getElementById('vunseal-result-wrap');
      C.setInlineAlert(errEl, '');
      if (submitBtn) submitBtn.disabled = true;

      try {
        const res = await C.apiFetch(`/api/admin/vault/${encodeURIComponent(caseCode)}/unseal`, {
          method: 'POST',
          body: JSON.stringify({ password, reason }),
        });
        document.getElementById('vunseal-password').value = '';
        const intBanner = document.getElementById('vunseal-integrity-banner');
        if (intBanner) {
          intBanner.className = `integrity-banner ${res.integrity?.valid ? 'is-valid' : 'is-tampered'}`;
          intBanner.textContent = `${res.integrity?.badgeLabel || ''} — ${res.integrity?.detail || ''}`;
        }
        document.getElementById('vunseal-meta-info').textContent = `${res.report?.category || ''} · Mức ${
          res.report?.riskLevel || 1
        } · Trạng thái ${res.report?.status || ''}`;
        document.getElementById('vunseal-report-text').textContent =
          res.report?.textContent || res.report?.studentNote || '(Không có văn bản)';

        const ocrRow = document.getElementById('vunseal-ocr-row');
        const ocrTxt = document.getElementById('vunseal-ocr-text');
        if (ocrRow && ocrTxt && res.report?.ocrText) {
          ocrTxt.textContent = res.report.ocrText;
          ocrRow.hidden = false;
        } else if (ocrRow) {
          ocrRow.hidden = true;
        }

        const notesWrap = document.getElementById('vunseal-notes-wrap');
        const notesList = document.getElementById('vunseal-notes-list');
        if (notesWrap && notesList) {
          notesList.textContent = '';
          const notes = res.report?.internalNotes || [];
          if (notes.length > 0) {
            for (const n of notes) {
              const li = document.createElement('li');
              li.textContent = `[${n.authorName || n.authorUsername}] ${n.content}`;
              notesList.appendChild(li);
            }
            notesWrap.hidden = false;
          } else {
            notesWrap.hidden = true;
          }
        }

        C.renderMessagesThread(
          document.getElementById('vunseal-messages-list'),
          res.messages || [],
          'COUNSELOR'
        );
        if (resWrap) resWrap.hidden = false;
      } catch (err) {
        C.setInlineAlert(errEl, err.message);
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });

    document.getElementById('btn-admin-logout').addEventListener('click', () => handleLogout(true));
    document.getElementById('btn-refresh-dashboard').addEventListener('click', async () => {
      const ok = await refreshDashboard({ preserveQueueScroll: true });
      if (ok) {
        C.showToast('Đã cập nhật dữ liệu mới nhất.', 'default');
      }
    });
    document.getElementById('btn-export-csv').addEventListener('click', exportCsv);
    document.getElementById('btn-print-report').addEventListener('click', printReport);

    document.getElementById('btn-sound-toggle').addEventListener('click', () => {
      state.soundEnabled = !state.soundEnabled;
      if (state.soundEnabled) unlockAudioContext();
      const btn = document.getElementById('btn-sound-toggle');
      const lbl = document.getElementById('sound-toggle-label');
      if (btn) btn.setAttribute('aria-pressed', String(state.soundEnabled));
      if (lbl) lbl.textContent = state.soundEnabled ? 'Âm báo: Bật' : 'Âm báo: Tắt';
    });

    document.getElementById('btn-jump-urgent')?.addEventListener('click', async () => {
      state.filterRisk = '3';
      state.filterStatus = '';
      for (const c of document.querySelectorAll('#risk-filter-chips .filter-chip')) {
        c.classList.toggle('is-active', c.getAttribute('data-risk') === '3');
      }
      for (const c of document.querySelectorAll('#status-filter-chips .filter-chip')) {
        c.classList.toggle('is-active', c.getAttribute('data-status') === '');
      }
      await refreshDashboard();
      const firstUrgent =
        state.lastReports.find(
          (r) =>
            Number(r.riskLevel) === 3 &&
            !['RESOLVED', 'SEALED_ARCHIVE', 'DELETED', 'resolved'].includes(r.status)
        ) || state.lastReports[0];
      if (firstUrgent) {
        await loadReportDetail(firstUrgent.caseCode, true, { explicit: true });
      }
    });

    for (const chip of document.querySelectorAll('#risk-filter-chips .filter-chip')) {
      chip.addEventListener('click', () => {
        for (const c of document.querySelectorAll('#risk-filter-chips .filter-chip')) {
          c.classList.remove('is-active');
        }
        chip.classList.add('is-active');
        state.filterRisk = chip.getAttribute('data-risk') || '';
        refreshDashboard();
      });
    }

    for (const chip of document.querySelectorAll('#status-filter-chips .filter-chip')) {
      chip.addEventListener('click', () => {
        for (const c of document.querySelectorAll('#status-filter-chips .filter-chip')) {
          c.classList.remove('is-active');
        }
        chip.classList.add('is-active');
        state.filterStatus = chip.getAttribute('data-status') || '';
        refreshDashboard();
      });
    }

    document.getElementById('triage-search-input')?.addEventListener('input', (e) => {
      state.searchQuery = e.target.value || '';
      renderTriageQueue(getFilteredReports());
    });

    document.getElementById('btn-mobile-back-list')?.addEventListener('click', () => {
      document.querySelector('.triage-list-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });

    document.getElementById('btn-cd-view-image').addEventListener('click', () => {
      C.openLightbox(document.getElementById('cd-evidence-img').src);
    });

    const statusSelect = document.getElementById('cd-status-select');
    statusSelect.addEventListener('change', async () => {
      if (!state.selectedCaseCode) return;
      const previousStatus = state.lastLoadedReportStatus || 'NEW';
      try {
        await C.apiFetch(`/api/counselor/reports/${encodeURIComponent(state.selectedCaseCode)}/status`, {
          method: 'PATCH',
          body: JSON.stringify({ status: statusSelect.value }),
        });
        state.lastLoadedReportStatus = statusSelect.value;
        C.showToast('Đã cập nhật trạng thái xử lý hồ sơ.', 'success');
        await refreshDashboard({ preserveQueueScroll: true });
      } catch (err) {
        statusSelect.value = previousStatus;
        C.showToast(err.message, 'error');
      }
    });

    // Propose Delete (COUNSELOR -> SUPER_ADMIN duyệt)
    document.getElementById('btn-propose-delete-case')?.addEventListener('click', async () => {
      if (!state.selectedCaseCode) return;
      const reason = window.prompt('Nhập lý do đề xuất xóa (tin rác / báo giả, tối thiểu 3 ký tự):', '');
      if (!reason || reason.trim().length < 3) return;
      try {
        await C.apiFetch(
          `/api/counselor/reports/${encodeURIComponent(state.selectedCaseCode)}/propose-delete`,
          {
            method: 'POST',
            body: JSON.stringify({ reason: reason.trim() }),
          }
        );
        C.showToast('Đã gắn cờ đề xuất xóa ca để Tổ trưởng xem xét.', 'success');
        await refreshDashboard({ preserveQueueScroll: true });
      } catch (err) {
        C.showToast(err.message, 'error');
      }
    });

    // Admin Soft Delete + Seal Evidence (SUPER_ADMIN)
    document.getElementById('btn-admin-soft-delete')?.addEventListener('click', async () => {
      if (!state.selectedCaseCode) return;
      const reason = window.prompt(
        `Xóa mềm & Niêm phong ca ${state.selectedCaseCode}? Nhập lý do bắt buộc (tối thiểu 3 ký tự):`,
        ''
      );
      if (!reason || reason.trim().length < 3) return;
      try {
        await C.apiFetch(`/api/counselor/reports/${encodeURIComponent(state.selectedCaseCode)}`, {
          method: 'DELETE',
          body: JSON.stringify({ reason: reason.trim() }),
        });
        C.showToast('Đã ẩn hồ sơ khỏi danh sách và lưu vào Kho niêm phong.', 'success');
        state.selectedCaseCode = null;
        await refreshDashboard({ preserveQueueScroll: true });
      } catch (err) {
        C.showToast(err.message, 'error');
      }
    });

    // Claim Case
    document.getElementById('btn-claim-case')?.addEventListener('click', async () => {
      if (!state.selectedCaseCode) return;
      try {
        await C.apiFetch(`/api/counselor/reports/${encodeURIComponent(state.selectedCaseCode)}/claim`, {
          method: 'POST',
        });
        C.showToast(`Đã nhận phụ trách ca ${state.selectedCaseCode}.`, 'success');
        await refreshDashboard({ preserveQueueScroll: true });
      } catch (err) {
        C.showToast(err.message, 'error');
      }
    });

    // Assign Case (SUPER_ADMIN)
    document.getElementById('btn-assign-case')?.addEventListener('click', async () => {
      if (!state.selectedCaseCode) return;
      const counselorUsername = document.getElementById('cd-assign-select')?.value || '';
      if (!counselorUsername) {
        C.showToast('Vui lòng chọn Tư vấn viên để phân công.', 'error');
        return;
      }
      try {
        await C.apiFetch(`/api/counselor/reports/${encodeURIComponent(state.selectedCaseCode)}/assign`, {
          method: 'PATCH',
          body: JSON.stringify({ counselorUsername }),
        });
        C.showToast(`Đã phân công ca ${state.selectedCaseCode} cho @${counselorUsername}.`, 'success');
        await refreshDashboard({ preserveQueueScroll: true });
      } catch (err) {
        C.showToast(err.message, 'error');
      }
    });

    // Lock / Unlock Student Chat (SUPER_ADMIN)
    document.getElementById('btn-toggle-chat-lock')?.addEventListener('click', async () => {
      if (!state.selectedCaseCode || !state.selectedReport) return;
      const nextLocked = !Boolean(state.selectedReport.isChatLocked);
      const reason = nextLocked
        ? window.prompt('Nhập lý do tạm khóa trò chuyện (tùy chọn):', 'Tạm khóa để bảo vệ an toàn / tránh tin rác') || ''
        : '';
      try {
        await C.apiFetch(`/api/counselor/reports/${encodeURIComponent(state.selectedCaseCode)}/lock`, {
          method: 'PATCH',
          body: JSON.stringify({ isChatLocked: nextLocked, reason }),
        });
        C.showToast(
          nextLocked ? 'Đã khóa tính năng nhắn tin từ phía học sinh.' : 'Đã mở khóa nhắn tin cho ca này.',
          'success'
        );
        await refreshDashboard({ preserveQueueScroll: true });
      } catch (err) {
        C.showToast(err.message, 'error');
      }
    });

    // Manual Risk Override with Mandatory Reason
    document.getElementById('btn-save-risk')?.addEventListener('click', async () => {
      if (!state.selectedCaseCode) return;
      const riskLevel = Number(document.getElementById('cd-risk-select')?.value || 1);
      const reasonInput = document.getElementById('cd-risk-reason');
      const reason = reasonInput ? reasonInput.value.trim() : '';
      if (!reason || reason.length < 3) {
        C.showToast('Vui lòng nhập lý do điều chỉnh mức rủi ro (tối thiểu 3 ký tự).', 'error');
        reasonInput?.focus();
        return;
      }
      try {
        await C.apiFetch(`/api/counselor/reports/${encodeURIComponent(state.selectedCaseCode)}/risk`, {
          method: 'PATCH',
          body: JSON.stringify({ riskLevel, reason }),
        });
        if (reasonInput) reasonInput.value = '';
        C.showToast(`Đã điều chỉnh mức rủi ro ca ${state.selectedCaseCode}.`, 'success');
        await refreshDashboard({ preserveQueueScroll: true });
      } catch (err) {
        C.showToast(err.message, 'error');
      }
    });

    // Quick Reply Templates Select
    const templateSelect = document.getElementById('cd-quick-template-select');
    const replyInput = document.getElementById('counselor-reply-input');
    templateSelect?.addEventListener('change', () => {
      const tplId = templateSelect.value;
      if (!tplId) return;
      const tpl = state.quickTemplates.find((t) => (t.id || t.title) === tplId);
      if (tpl && replyInput) {
        const existing = replyInput.value.trim();
        replyInput.value = existing ? `${existing}\n\n${tpl.content}` : tpl.content;
        replyInput.focus();
      }
      templateSelect.value = '';
    });

    const replyForm = document.getElementById('counselor-reply-form');
    const replyBtn = document.getElementById('btn-counselor-reply');

    C.attachImeSafeEnter(replyInput, replyForm);

    replyForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.selectedCaseCode) return;
      const content = replyInput.value.trim();
      if (!content) return;

      replyBtn.disabled = true;
      try {
        await C.apiFetch(`/api/counselor/reports/${encodeURIComponent(state.selectedCaseCode)}/messages`, {
          method: 'POST',
          body: JSON.stringify({ content }),
        });
        replyInput.value = '';
        await refreshDashboard({ preserveQueueScroll: true });
        C.showToast('Đã gửi phản hồi ẩn danh tới học sinh.', 'success');
      } catch (err) {
        C.showToast(err.message, 'error');
      } finally {
        replyBtn.disabled = false;
        replyInput.focus();
      }
    });

    // Internal Notes
    const noteForm = document.getElementById('cd-internal-note-form');
    const noteInput = document.getElementById('cd-internal-note-input');
    const noteBtn = document.getElementById('btn-add-internal-note');
    noteForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.selectedCaseCode) return;
      const content = noteInput.value.trim();
      if (!content) return;
      noteBtn.disabled = true;
      try {
        const res = await C.apiFetch(
          `/api/counselor/reports/${encodeURIComponent(state.selectedCaseCode)}/notes`,
          {
            method: 'POST',
            body: JSON.stringify({ content }),
          }
        );
        noteInput.value = '';
        if (Array.isArray(res.internalNotes)) {
          renderInternalNotes(res.internalNotes);
        } else {
          await loadReportDetail(state.selectedCaseCode, false);
        }
        C.showToast('Đã lưu ghi chú nội bộ bảo mật.', 'success');
      } catch (err) {
        C.showToast(err.message, 'error');
      } finally {
        noteBtn.disabled = false;
      }
    });

    // Audit Logs Tab Listeners
    document.getElementById('audit-filter-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      loadAuditLogs(1);
    });
    document.getElementById('btn-audit-reset')?.addEventListener('click', () => {
      const a = document.getElementById('audit-action-filter');
      const u = document.getElementById('audit-actor-filter');
      const c = document.getElementById('audit-case-filter');
      if (a) a.value = '';
      if (u) u.value = '';
      if (c) c.value = '';
      loadAuditLogs(1);
    });
    document.getElementById('btn-refresh-audit')?.addEventListener('click', () => loadAuditLogs(state.auditPage));
    document.getElementById('btn-audit-prev')?.addEventListener('click', () => {
      if (state.auditPage > 1) loadAuditLogs(state.auditPage - 1);
    });
    document.getElementById('btn-audit-next')?.addEventListener('click', () => {
      if (state.auditPage < state.auditTotalPages) loadAuditLogs(state.auditPage + 1);
    });

    // System Health & Aggregate Export Listeners
    document.getElementById('btn-refresh-health')?.addEventListener('click', loadSystemHealth);
    document.getElementById('btn-export-aggregate-csv')?.addEventListener('click', () =>
      downloadAggregateAnalytics('csv')
    );
    document.getElementById('btn-export-aggregate-json')?.addEventListener('click', () =>
      downloadAggregateAnalytics('json')
    );
    document.getElementById('btn-trend-weekly')?.addEventListener('click', () => {
      state.trendMode = 'weekly';
      document.getElementById('btn-trend-weekly')?.classList.add('is-active');
      document.getElementById('btn-trend-monthly')?.classList.remove('is-active');
      if (state.lastAnalytics) renderTrendsChart(state.lastAnalytics);
    });
    document.getElementById('btn-trend-monthly')?.addEventListener('click', () => {
      state.trendMode = 'monthly';
      document.getElementById('btn-trend-monthly')?.classList.add('is-active');
      document.getElementById('btn-trend-weekly')?.classList.remove('is-active');
      if (state.lastAnalytics) renderTrendsChart(state.lastAnalytics);
    });

    // User Management Modals (SUPER_ADMIN)
    document.getElementById('btn-open-create-user')?.addEventListener('click', () => openUserModal(null));

    const userForm = document.getElementById('user-form');
    userForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('uf-error');
      const submitBtn = document.getElementById('btn-uf-submit');
      C.setInlineAlert(errEl, '');

      const id = document.getElementById('uf-user-id').value.trim();
      const username = document.getElementById('uf-username').value.trim();
      const fullName = document.getElementById('uf-fullname').value.trim();
      const password = document.getElementById('uf-password').value;
      const role = document.getElementById('uf-role').value;

      submitBtn.disabled = true;
      try {
        if (id) {
          await C.apiFetch(`/api/admin/users/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ fullName, role }),
          });
          document.getElementById('user-form-dialog').close();
          C.showToast('Đã cập nhật thông tin tài khoản.', 'success');
          if (id === String(state.user?.id)) {
            await restoreSession();
            return;
          }
        } else {
          await C.apiFetch('/api/admin/users', {
            method: 'POST',
            body: JSON.stringify({ username, fullName, password, role }),
          });
          document.getElementById('user-form-dialog').close();
          C.showToast(`Đã tạo tài khoản @${username} (cần đổi mật khẩu khi đăng nhập lần đầu).`, 'success');
        }
        await loadUsersList();
      } catch (err) {
        C.setInlineAlert(errEl, err.message);
      } finally {
        submitBtn.disabled = false;
      }
    });

    const resetPwForm = document.getElementById('reset-pw-form');
    resetPwForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('rp-error');
      const submitBtn = document.getElementById('btn-rp-submit');
      C.setInlineAlert(errEl, '');

      const id = document.getElementById('rp-user-id').value.trim();
      const password = document.getElementById('rp-new-password').value;

      submitBtn.disabled = true;
      try {
        await C.apiFetch(`/api/admin/users/${encodeURIComponent(id)}/password`, {
          method: 'PATCH',
          body: JSON.stringify({ password }),
        });
        document.getElementById('reset-pw-dialog').close();
        C.showToast('Đã cấp lại mật khẩu mới.', 'success');
        await loadUsersList();
      } catch (err) {
        C.setInlineAlert(errEl, err.message);
      } finally {
        submitBtn.disabled = false;
      }
    });

    C.onThemeChange(() => {
      if (state.lastAnalytics && state.user && !state.user.mustChangePassword) {
        renderCharts(state.lastAnalytics, { forceRedraw: true });
      }
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    C.initThemeToggle();
    C.initModernWebFallbacks();
    initIdleTimeoutTracking();
    initAdminPortal();
    C.refreshIcons();
    restoreSession();
  });
})();
