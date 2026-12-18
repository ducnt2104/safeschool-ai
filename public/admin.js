(() => {
  'use strict';

  const C = window.SafeSchoolCommon;

  const state = {
    user: null,
    activeTab: 'reports',
    filterStatus: '',
    filterRisk: '',
    searchQuery: '',
    selectedTokenId: null,
    lastDetailMessagesSig: '',
    detailRequestSeq: 0,
    explicitDetailSeq: 0,
    dashboardRequestSeq: 0,
    lastAnalytics: null,
    lastAnalyticsSig: '',
    lastReports: [],
    lastUrgentCount: null,
    lastLoadedReportStatus: null,
    users: [],
    riskChart: null,
    categoryChart: null,
    alertEventSource: null,
    pollTimerId: null,
    soundEnabled: true,
    audioCtx: null,
  };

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
      (r) => Number(r.riskLevel) === 3 && r.status !== 'resolved'
    );
    const count = Math.max(Number(urgentActiveCount || 0), activeUrgentReports.length);

    if (count > 0) {
      textEl.textContent = `Có ${count} ca Mức 3 (Báo động đỏ) chưa xử lý xong — cần Tổ Tư vấn can thiệp ngay lập tức!`;
      banner.hidden = false;
    } else {
      banner.hidden = true;
    }
  }

  // ==================== CHARTS (3 RISK LEVELS + CATEGORIES) ====================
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
  }

  function getFilteredReports() {
    const q = String(state.searchQuery || '').trim().toLowerCase();
    if (!q) return state.lastReports || [];
    return (state.lastReports || []).filter((item) => {
      const hay = `${item.tokenId || ''} ${item.category || ''} ${item.textContent || ''} ${
        item.ocrText || ''
      }`.toLowerCase();
      return hay.includes(q);
    });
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
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('role', 'listitem');
      const isLevel3Unresolved = Number(item.riskLevel) === 3 && item.status !== 'resolved';
      btn.className = `triage-item${state.selectedTokenId === item.tokenId ? ' is-selected' : ''}${
        isLevel3Unresolved ? ' is-urgent-level-3' : ''
      }`;

      const top = document.createElement('div');
      top.className = 'triage-item-top';

      const codeSpan = document.createElement('code');
      codeSpan.className = 'ticket-code-pill';
      codeSpan.textContent = item.tokenId;

      const riskMeta = C.RISK_META[item.riskLevel] || C.RISK_META[1];
      const riskSpan = document.createElement('span');
      riskSpan.className = `risk-pill ${riskMeta.cls}${isLevel3Unresolved ? ' is-flashing' : ''}`;
      riskSpan.textContent = riskMeta.shortLabel;

      const statusMeta = C.STATUS_META[item.status] || C.STATUS_META.pending;
      const statusSpan = document.createElement('span');
      statusSpan.className = `status-pill ${statusMeta.cls}`;
      statusSpan.textContent = statusMeta.label;

      top.append(codeSpan, riskSpan, statusSpan);

      const authScore = Number.isFinite(Number(item.authenticityScore))
        ? Math.max(0, Math.min(100, Math.round(Number(item.authenticityScore))))
        : 100;
      let forensicsRow = null;
      if (item.suspectedAiOrEdited) {
        forensicsRow = document.createElement('div');
        forensicsRow.className = 'triage-item-forensics';
        const warnPill = document.createElement('span');
        warnPill.className = 'forensics-pill is-warning';
        warnPill.textContent = `Nghi ngờ AI/Chỉnh sửa · ${authScore}/100`;
        forensicsRow.appendChild(warnPill);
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
      leftFoot.textContent = `${C.GRADE_META[item.gradeLevel] || 'Ẩn danh'} · ${item.messageCount || 0} tin nhắn`;

      const rightFoot = document.createElement('span');
      rightFoot.textContent = C.formatDateTime(item.createdAt);

      foot.append(leftFoot, rightFoot);
      if (forensicsRow) {
        btn.append(top, forensicsRow, cat, preview, foot);
      } else {
        btn.append(top, cat, preview, foot);
      }

      btn.addEventListener('click', () => {
        loadReportDetail(item.tokenId, true, { explicit: true });
      });

      listEl.appendChild(btn);
    }

    if (preserveScroll) {
      listEl.scrollTop = prevScrollTop;
    }
  }

  async function loadReportDetail(tokenId, scrollOnMobile = false, { explicit = false } = {}) {
    if (explicit) {
      state.explicitDetailSeq += 1;
    }
    const reqSeq = ++state.detailRequestSeq;
    try {
      const data = await C.apiFetch(`/api/counselor/reports/${encodeURIComponent(tokenId)}`);
      if (reqSeq !== state.detailRequestSeq) return;
      const report = data.report || data.ticket;
      const messages = data.messages || [];
      state.selectedTokenId = report.tokenId;

      for (const node of document.querySelectorAll('.triage-item')) {
        const c = node.querySelector('code')?.textContent;
        node.classList.toggle('is-selected', c === report.tokenId);
      }

      document.getElementById('cd-code').textContent = report.tokenId;

      const riskMeta = C.RISK_META[report.riskLevel] || C.RISK_META[1];
      const riskEl = document.getElementById('cd-risk');
      riskEl.className = `risk-pill ${riskMeta.cls}`;
      riskEl.textContent = riskMeta.label;

      document.getElementById('cd-grade').textContent = C.GRADE_META[report.gradeLevel] || 'Ẩn danh';

      const dupBadge = document.getElementById('cd-dup-badge');
      if (dupBadge) {
        if (report.isDuplicate) {
          dupBadge.textContent = `Trùng với ${report.duplicateOfTokenId || 'hồ sơ trước'}`;
          dupBadge.hidden = false;
        } else {
          dupBadge.hidden = true;
        }
      }

      document.getElementById('cd-category').textContent = report.category;
      document.getElementById('cd-meta').textContent = `Tiếp nhận: ${C.formatDateTime(
        report.createdAt
      )} · Độ tin cậy AI: ${report.confidenceScore}%${
        report.assignedCounselor ? ` · Phụ trách: ${report.assignedCounselor}` : ''
      }`;
      document.getElementById('cd-status-select').value = report.status;
      state.lastLoadedReportStatus = report.status;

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
                li.textContent = reason;
                forensicsReasonsEl.appendChild(li);
              }
            } else {
              const li = document.createElement('li');
              li.textContent = isSuspected
                ? 'Phát hiện bất thường trong siêu dữ liệu hoặc cấu trúc điểm ảnh.'
                : 'Không phát hiện dấu hiệu tạo bởi AI hoặc chỉnh sửa cục bộ bất thường.';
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
      const nextMsgSig = C.buildMessagesSignature(report.tokenId, messages);
      if (nextMsgSig !== state.lastDetailMessagesSig) {
        state.lastDetailMessagesSig = nextMsgSig;
        C.renderMessagesThread(msgListEl, messages, 'COUNSELOR');
      }

      if (scrollOnMobile && window.innerWidth < 960) {
        document.getElementById('counselor-detail-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
        handleLogout(false);
        C.showToast(err.message, 'error');
      } else if (reqSeq === state.detailRequestSeq) {
        C.showToast(err.message, 'error');
      }
    }
  }

  async function refreshDashboard({ preserveQueueScroll = false } = {}) {
    if (!state.user) return false;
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

      document.getElementById('tab-reports-count').textContent = String(analytics.total || 0);
      document.getElementById('kpi-total').textContent = String(analytics.total || 0);
      document.getElementById('kpi-urgent').textContent = String(analytics.urgentActiveCount || 0);
      document.getElementById('kpi-pending').textContent = String(analytics.byStatus?.pending || 0);
      document.getElementById('kpi-resolved').textContent = String(analytics.byStatus?.resolved || 0);

      updateUrgentBanner(analytics.urgentActiveCount, reports);
      renderCharts(analytics);
      renderTriageQueue(getFilteredReports(), { preserveScroll: preserveQueueScroll });

      if (state.selectedTokenId && expSeqAtStart === state.explicitDetailSeq) {
        const stillExists = reports.some((r) => r.tokenId === state.selectedTokenId);
        if (stillExists) {
          await loadReportDetail(state.selectedTokenId, false);
        } else {
          state.selectedTokenId = null;
          state.lastDetailMessagesSig = '';
          state.lastLoadedReportStatus = null;
          document.getElementById('counselor-detail-empty').hidden = false;
          document.getElementById('counselor-detail-content').hidden = true;
        }
      }
      return true;
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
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
    if (!state.user || typeof window.EventSource !== 'function') return;

    const es = new window.EventSource('/api/counselor/alerts/stream');
    state.alertEventSource = es;
    const badge = document.getElementById('realtime-status-badge');

    es.addEventListener('connected', () => {
      if (badge) badge.textContent = 'Real-time SSE đang bật';
    });

    es.addEventListener('urgent_report', (e) => {
      let payload = {};
      try {
        payload = JSON.parse(e.data || '{}');
      } catch {
        payload = {};
      }
      playUrgentAlertSound();
      C.showToast(`BÁO ĐỘNG ĐỎ (Mức 3): Hồ sơ mới ${payload.tokenId || ''} cần xử lý ngay!`, 'error');
      C.announceSR(`Báo động đỏ mức 3: hồ sơ mới ${payload.tokenId || ''}`);
      refreshDashboard({ preserveQueueScroll: true });
    });

    const onChangeEvent = () => {
      refreshDashboard({ preserveQueueScroll: true });
    };
    es.addEventListener('new_report', onChangeEvent);
    es.addEventListener('student_message', onChangeEvent);
    es.addEventListener('counselor_message', onChangeEvent);
    es.addEventListener('status_changed', onChangeEvent);
    es.addEventListener('account_revoked', () => {
      handleLogout(false);
      C.showToast('Phiên làm việc của bạn đã bị thu hồi.', 'error');
    });

    es.onerror = () => {
      if (badge) badge.textContent = 'Đang kết nối lại Real-time...';
    };

    if (!state.pollTimerId) {
      state.pollTimerId = window.setInterval(() => {
        if (state.user) refreshDashboard({ preserveQueueScroll: true });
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
      'Token_ID',
      'Muc_Do_Rui_Ro',
      'Khan_Cap',
      'Phan_Loai',
      'Khoi_Lop',
      'Trang_Thai',
      'Trung_Lap',
      'Diem_Xac_Thuc_Anh',
      'Nghi_Ngo_AI_Chinh_Sua',
      'Van_Ban_OCR',
      'Dau_Hieu_AI',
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
        r.tokenId,
        C.RISK_META[r.riskLevel]?.shortLabel || r.riskLevel,
        r.riskLevel === 3 ? 'CO' : 'KHONG',
        r.category,
        C.GRADE_META[r.gradeLevel] || 'Ẩn danh',
        C.STATUS_META[r.status]?.label || r.status,
        r.isDuplicate ? `Trung ${r.duplicateOfTokenId || ''}` : 'Khong',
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
          'Token ID',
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
            r.tokenId,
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

  // ==================== SUPER_ADMIN USER MANAGEMENT (RBAC) ====================
  async function loadUsersList() {
    if (!state.user || state.user.role !== 'SUPER_ADMIN') return;
    try {
      const data = await C.apiFetch('/api/admin/users');
      state.users = data.users || [];
      renderUsersList();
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
      roleBadge.textContent = u.role === 'SUPER_ADMIN' ? 'Tổ trưởng (SUPER_ADMIN)' : 'Tư vấn viên (COUNSELOR)';

      const statusBadge = document.createElement('span');
      statusBadge.className = `status-pill ${u.isActive ? 'status-resolved' : 'status-pending'}`;
      statusBadge.textContent = u.isActive ? 'Đang hoạt động' : 'Đã khóa';

      titleLine.append(nameStrong, userCode, roleBadge, statusBadge);

      const metaLine = document.createElement('div');
      metaLine.className = 'user-row-meta';
      metaLine.textContent = `Tạo bởi: ${u.createdBy || 'SYSTEM'} · Đăng nhập gần nhất: ${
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

      actions.append(editBtn, pwBtn, lockBtn, delBtn);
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

  // ==================== AUTH & ADMIN TABS ====================
  function switchAdminTab(tabName) {
    if (tabName === 'users' && state.user?.role !== 'SUPER_ADMIN') {
      tabName = 'reports';
    }
    state.activeTab = tabName;
    const reportsTab = document.getElementById('tab-admin-reports');
    const usersTab = document.getElementById('tab-admin-users');
    const reportsPanel = document.getElementById('panel-admin-reports');
    const usersPanel = document.getElementById('panel-admin-users');

    const isReports = tabName === 'reports';
    reportsTab.classList.toggle('is-active', isReports);
    reportsTab.setAttribute('aria-selected', String(isReports));
    usersTab.classList.toggle('is-active', !isReports);
    usersTab.setAttribute('aria-selected', String(!isReports));

    reportsPanel.hidden = !isReports;
    usersPanel.hidden = isReports;

    if (!isReports) {
      loadUsersList();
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

    const isLoggedIn = Boolean(user);
    loginGate.hidden = isLoggedIn;
    workspace.hidden = !isLoggedIn;
    if (userPill) userPill.hidden = !isLoggedIn;
    if (soundBtn) soundBtn.hidden = !isLoggedIn;

    if (isLoggedIn) {
      const roleShort = user.role === 'SUPER_ADMIN' ? 'Tổ trưởng' : 'Tư vấn viên';
      if (userDisplay) userDisplay.textContent = `${user.fullName} (${roleShort})`;

      const isSuperAdmin = user.role === 'SUPER_ADMIN';
      if (usersTab) usersTab.hidden = !isSuperAdmin;
      if (!isSuperAdmin && usersPanel) usersPanel.hidden = true;

      switchAdminTab('reports');
      refreshDashboard();
      connectAlertStream();
      C.refreshIcons();
    } else {
      disconnectAlertStream();
      if (usersTab) usersTab.hidden = true;
      if (usersPanel) usersPanel.hidden = true;
    }
  }

  async function handleLogout(notify = true) {
    try {
      await C.apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // Clear client state even if request fails
    }
    state.selectedTokenId = null;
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

    document.getElementById('tab-admin-reports').addEventListener('click', () => switchAdminTab('reports'));
    document.getElementById('tab-admin-users').addEventListener('click', () => switchAdminTab('users'));

    document.getElementById('btn-admin-logout').addEventListener('click', () => handleLogout(true));
    document.getElementById('btn-refresh-dashboard').addEventListener('click', async () => {
      const ok = await refreshDashboard({ preserveQueueScroll: true });
      if (ok) {
        C.showToast('Đã đồng bộ dữ liệu MongoDB mới nhất.', 'default');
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
      const firstUrgent = state.lastReports.find((r) => Number(r.riskLevel) === 3 && r.status !== 'resolved') || state.lastReports[0];
      if (firstUrgent) {
        await loadReportDetail(firstUrgent.tokenId, true, { explicit: true });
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
      if (!state.selectedTokenId) return;
      const previousStatus = state.lastLoadedReportStatus || 'pending';
      try {
        await C.apiFetch(`/api/counselor/reports/${encodeURIComponent(state.selectedTokenId)}/status`, {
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

    const replyForm = document.getElementById('counselor-reply-form');
    const replyInput = document.getElementById('counselor-reply-input');
    const replyBtn = document.getElementById('btn-counselor-reply');

    C.attachImeSafeEnter(replyInput, replyForm);

    replyForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.selectedTokenId) return;
      const content = replyInput.value.trim();
      if (!content) return;

      replyBtn.disabled = true;
      try {
        await C.apiFetch(`/api/counselor/reports/${encodeURIComponent(state.selectedTokenId)}/messages`, {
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
          C.showToast(`Đã tạo tài khoản @${username} thành công.`, 'success');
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
      } catch (err) {
        C.setInlineAlert(errEl, err.message);
      } finally {
        submitBtn.disabled = false;
      }
    });

    C.onThemeChange(() => {
      if (state.lastAnalytics && state.user) {
        renderCharts(state.lastAnalytics, { forceRedraw: true });
      }
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    C.initThemeToggle();
    C.initModernWebFallbacks();
    initAdminPortal();
    C.refreshIcons();
    restoreSession();
  });
})();
