(() => {
  'use strict';

  const STORAGE_THEME = 'safeschool_theme';

  const RISK_META = {
    1: {
      level: 1,
      shortLabel: 'Mức 1 – Thấp',
      label: 'Mức 1 – Thấp (Cảnh báo & Hướng dẫn)',
      cls: 'risk-level-1',
    },
    2: {
      level: 2,
      shortLabel: 'Mức 2 – Trung bình',
      label: 'Mức 2 – Trung bình (Can thiệp tư vấn)',
      cls: 'risk-level-2',
    },
    3: {
      level: 3,
      shortLabel: 'Mức 3 – Khẩn cấp',
      label: 'Mức 3 – Khẩn cấp (Báo động đỏ)',
      cls: 'risk-level-3',
    },
  };

  const STATUS_META = {
    NEW: { label: 'Chờ xử lý', cls: 'status-new' },
    IN_PROGRESS: { label: 'Đang xử lý', cls: 'status-in_progress' },
    WAITING_STUDENT: { label: 'Chờ học sinh phản hồi', cls: 'status-waiting_student' },
    RESOLVED: { label: 'Đã xử lý', cls: 'status-resolved' },
    SEALED_ARCHIVE: { label: 'Đã niêm phong bằng chứng', cls: 'status-sealed_archive' },
    DELETED: { label: 'Đã đóng / Xóa mềm', cls: 'status-deleted' },
    pending: { label: 'Chờ xử lý', cls: 'status-new' },
    in_progress: { label: 'Đang xử lý', cls: 'status-in_progress' },
    resolved: { label: 'Đã xử lý', cls: 'status-resolved' },
  };

  const GRADE_META = {
    '10': 'Khối 10',
    '11': 'Khối 11',
    '12': 'Khối 12',
    ANONYMOUS: 'Ẩn danh hoàn toàn',
  };

  const themeChangeCallbacks = new Set();

  function onThemeChange(cb) {
    if (typeof cb === 'function') themeChangeCallbacks.add(cb);
  }

  function initModernWebFallbacks() {
    if (!Object.hasOwn(HTMLElement.prototype, 'popover')) {
      import('https://unpkg.com/@oddbird/popover-polyfill@latest/dist/popover.min.js').catch(() => {});
    }

    if (!('commandForElement' in HTMLButtonElement.prototype)) {
      document.addEventListener('click', (event) => {
        const btn = event.target.closest('button[command][commandfor]');
        if (!btn) return;
        const target = document.getElementById(btn.getAttribute('commandfor'));
        if (!target || target.tagName !== 'DIALOG') return;
        const cmd = btn.getAttribute('command');
        if (cmd === 'show-modal' && !target.open) {
          target.showModal();
        } else if ((cmd === 'close' || cmd === 'request-close') && target.open) {
          target.close();
        }
      });
    }

    if (!('closedBy' in HTMLDialogElement.prototype)) {
      const isOutside = (e, dialog) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
        let pressedOutside = false;
        dialog.addEventListener('pointerdown', (e) => {
          pressedOutside = isOutside(e, dialog);
        });
        dialog.addEventListener('pointerup', (e) => {
          if (pressedOutside && isOutside(e, dialog)) {
            dialog.close();
          }
          pressedOutside = false;
        });
      }
    }

    for (const dialog of document.querySelectorAll('dialog')) {
      dialog.addEventListener('close', () => {
        dialog.returnValue = '';
      });
    }
  }

  function announceSR(text) {
    if (typeof document.ariaNotify === 'function') {
      document.ariaNotify(text);
      return;
    }
    const region = document.getElementById('sr-announcer');
    if (region) {
      region.textContent = '';
      window.setTimeout(() => {
        region.textContent = text;
      }, 40);
    }
  }

  function showToast(message, variant = 'default') {
    if (document.querySelector('dialog[open]')) {
      announceSR(message);
      return;
    }

    const region = document.getElementById('toast-region');
    if (!region) return;

    const toast = document.createElement('div');
    toast.className = `toast-item${variant === 'success' ? ' is-success' : variant === 'error' ? ' is-error' : ''}`;
    toast.setAttribute('popover', 'manual');

    const span = document.createElement('span');
    span.textContent = message;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'toast-close-btn';
    closeBtn.setAttribute('aria-label', 'Đóng thông báo');
    closeBtn.textContent = '×';

    toast.append(span, closeBtn);
    region.appendChild(toast);

    const dismiss = () => {
      if (!toast.isConnected) return;
      try {
        if (typeof toast.hidePopover === 'function') toast.hidePopover();
      } catch {
        // Ignore if already closed
      }
      window.setTimeout(() => {
        if (toast.isConnected) toast.remove();
      }, 200);
    };

    closeBtn.addEventListener('click', dismiss);

    try {
      if (typeof toast.showPopover === 'function') {
        toast.showPopover();
      } else {
        toast.classList.add(':popover-open');
      }
    } catch {
      toast.classList.add(':popover-open');
    }

    announceSR(message);

    let timer = window.setTimeout(dismiss, 4500);
    toast.addEventListener('focusin', () => window.clearTimeout(timer));
    toast.addEventListener('focusout', () => {
      timer = window.setTimeout(dismiss, 3000);
    });
  }

  function refreshIcons() {
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  function formatDateTime(iso) {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return String(iso);
    return date.toLocaleString('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
  }

  function formatByteSize(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function setInlineAlert(el, message) {
    if (!el) return;
    if (!message) {
      el.hidden = true;
      el.textContent = '';
    } else {
      el.textContent = message;
      el.hidden = false;
    }
  }

  function attachImeSafeEnter(textarea, form) {
    if (!textarea || !form) return;
    let lastCompositionEndAt = null;
    textarea.addEventListener('compositionend', (e) => {
      lastCompositionEndAt = e.timeStamp;
    });
    textarea.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (e.isComposing || e.keyCode === 229) return;
        if (lastCompositionEndAt !== null && Math.abs(e.timeStamp - lastCompositionEndAt) < 50) {
          return;
        }
        form.requestSubmit();
      }
    });
  }

  async function apiFetch(url, options = {}) {
    const headers = new Headers(options.headers || {});
    if (options.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    const res = await fetch(url, {
      method: options.method || 'GET',
      headers,
      body: options.body,
      credentials: 'same-origin',
    });

    let data = {};
    try {
      data = await res.json();
    } catch {
      data = { ok: false, error: 'Phản hồi máy chủ không hợp lệ.' };
    }

    if (!res.ok) {
      const err = new Error(data.error || `Lỗi máy chủ (${res.status})`);
      err.status = res.status;
      err.code = data.code || 'API_ERROR';
      err.retryAfterSeconds = data.retryAfterSeconds;
      throw err;
    }
    return data;
  }

  async function streamSseRequest(url, payload, onEvent, signal) {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      credentials: 'same-origin',
      body: JSON.stringify(payload || {}),
      signal,
    });

    const contentType = res.headers.get('content-type') || '';
    if (!res.ok || !contentType.includes('text/event-stream') || !res.body) {
      let data = { error: `Lỗi máy chủ (${res.status})`, code: 'STREAM_ERROR' };
      try {
        data = await res.json();
      } catch {
        // Keep status message
      }
      const err = new Error(data.error || `Lỗi máy chủ (${res.status})`);
      err.status = res.status;
      err.code = data.code || 'STREAM_ERROR';
      throw err;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    const processChunkBlock = (block) => {
      if (!block.trim()) return;
      let eventName = 'message';
      const dataLines = [];
      for (const rawLine of block.split(/\r?\n/)) {
        if (rawLine.startsWith('event:')) {
          eventName = rawLine.slice(6).trim();
        } else if (rawLine.startsWith('data:')) {
          dataLines.push(rawLine.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) return;
      const rawData = dataLines.join('\n');
      let parsed = rawData;
      try {
        parsed = JSON.parse(rawData);
      } catch {
        // Keep raw string
      }
      onEvent(eventName, parsed);
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() || '';
      for (const part of parts) {
        processChunkBlock(part);
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      processChunkBlock(buffer);
    }
  }

  function renderFormattedAssistantText(container, text) {
    container.textContent = '';
    const lines = String(text || '').split(/\r?\n/);
    let currentList = null;

    const appendInlineBold = (parent, lineStr) => {
      const parts = lineStr.split(/(\*\*[^*]+\*\*)/g);
      for (const part of parts) {
        if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
          const strong = document.createElement('strong');
          strong.textContent = part.slice(2, -2);
          parent.appendChild(strong);
        } else if (part) {
          parent.appendChild(document.createTextNode(part));
        }
      }
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        currentList = null;
        continue;
      }
      const bulletMatch = line.match(/^(?:[-*•]|\d+\.)\s+(.+)$/);
      if (bulletMatch) {
        if (!currentList) {
          currentList = document.createElement('ul');
          container.appendChild(currentList);
        }
        const li = document.createElement('li');
        appendInlineBold(li, bulletMatch[1]);
        currentList.appendChild(li);
      } else {
        currentList = null;
        const p = document.createElement('p');
        appendInlineBold(p, line);
        container.appendChild(p);
      }
    }
  }

  function buildMessagesSignature(tokenId, messages) {
    return JSON.stringify({
      tokenId: String(tokenId || ''),
      items: (messages || []).map((m) => [
        m.id || '',
        m.senderRole || '',
        m.senderLabel || '',
        m.content || '',
        m.createdAt || '',
      ]),
    });
  }

  function renderMessagesThread(container, messages, viewerRole) {
    container.textContent = '';
    if (!messages || messages.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'msg-empty-hint';
      empty.textContent =
        viewerRole === 'STUDENT'
          ? 'Chưa có tin nhắn nào. Bạn có thể gửi lời nhắn ẩn danh để Thầy/Cô Tổ Tư vấn và Trợ lý AI hỗ trợ ngay.'
          : 'Chưa có tin nhắn trao đổi nào. Hãy gửi phản hồi đầu tiên để trấn an và hướng dẫn học sinh.';
      container.appendChild(empty);
      return;
    }

    for (const msg of messages) {
      const bubble = document.createElement('div');
      const role = String(msg.senderRole || 'STUDENT').toUpperCase();
      let roleClass = 'is-student';
      let defaultSender = 'Học sinh (Ẩn danh)';

      if (role === 'AI') {
        roleClass = 'is-ai';
        defaultSender = 'Trợ lý AI Sơ cứu 24/7';
      } else if (role === 'COUNSELOR') {
        roleClass = 'is-counselor';
        defaultSender = 'Thầy/Cô Tổ Tư vấn';
      }

      bubble.className = `msg-bubble ${roleClass}`;

      const body = document.createElement('div');
      if (role === 'AI') {
        renderFormattedAssistantText(body, msg.content);
      } else {
        body.textContent = msg.content;
      }

      const meta = document.createElement('span');
      meta.className = 'msg-meta';
      const label = msg.senderLabel || defaultSender;
      meta.textContent = `${label} · ${formatDateTime(msg.createdAt)}`;

      bubble.append(body, meta);
      container.appendChild(bubble);
    }
    container.scrollTop = container.scrollHeight;
  }

  function openLightbox(src) {
    if (!src) return;
    const dialog = document.getElementById('image-lightbox-dialog');
    const img = document.getElementById('lightbox-img');
    if (!dialog || !img) return;
    img.src = src;
    dialog.showModal();
  }

  function getStoredTheme() {
    try {
      const value = localStorage.getItem(STORAGE_THEME);
      return value === 'dark' || value === 'light' ? value : null;
    } catch {
      return null;
    }
  }

  function applyTheme(storedPreference) {
    const prefersDark = Boolean(
      window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
    );
    const effective = storedPreference || (prefersDark ? 'dark' : 'light');
    const isDark = effective === 'dark';

    document.documentElement.classList.toggle('dark', isDark);
    document.documentElement.classList.toggle('light', !isDark);

    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) {
      meta.content = storedPreference || 'light dark';
    }

    const btn = document.getElementById('btn-theme-toggle');
    const label = document.getElementById('theme-toggle-label');
    if (btn) {
      btn.setAttribute('aria-pressed', String(isDark));
      btn.setAttribute('aria-label', isDark ? 'Chuyển sang chế độ Sáng' : 'Chuyển sang chế độ Tối');
    }
    if (label) {
      label.textContent = isDark ? 'Sáng' : 'Tối';
    }

    for (const cb of themeChangeCallbacks) {
      try {
        cb(isDark);
      } catch {
        // Ignore callback errors
      }
    }
  }

  function initThemeToggle() {
    applyTheme(getStoredTheme());

    const toggleBtn = document.getElementById('btn-theme-toggle');
    if (toggleBtn) {
      toggleBtn.addEventListener('click', () => {
        const currentlyDark = document.documentElement.classList.contains('dark');
        const nextTheme = currentlyDark ? 'light' : 'dark';
        try {
          localStorage.setItem(STORAGE_THEME, nextTheme);
        } catch {
          // Ignore storage blocks
        }
        applyTheme(nextTheme);
        announceSR(
          nextTheme === 'dark' ? 'Đã chuyển sang chế độ Tối.' : 'Đã chuyển sang chế độ Sáng.'
        );
      });
    }

    if (window.matchMedia) {
      const media = window.matchMedia('(prefers-color-scheme: dark)');
      const onOsChange = () => {
        if (!getStoredTheme()) applyTheme(null);
      };
      if (typeof media.addEventListener === 'function') {
        media.addEventListener('change', onOsChange);
      }
    }

    window.addEventListener('storage', (event) => {
      if (event.key === STORAGE_THEME) {
        applyTheme(getStoredTheme());
      }
    });
  }

  /**
   * Phản hồi Sơ cứu Tâm lý Tức thì phía Client (0ms - không phải chờ mạng).
   */
  function computeInstantFirstAidClient(rawText) {
    const lower = String(rawText || '').toLowerCase();
    const urgentKeywords = [
      'tự tử',
      'tu tu',
      'tự hại',
      'rạch tay',
      'muốn chết',
      'nhảy lầu',
      'giết',
      'đánh hội đồng',
      'tống tiền',
      'ảnh nóng',
      'clip nóng',
      'tung ảnh',
      'suicide',
      'kill myself',
      'blackmail',
    ];
    const isUrgent = urgentKeywords.some((k) => lower.includes(k));
    if (isUrgent) {
      return {
        isUrgent: true,
        headline: 'Sơ cứu khẩn cấp tức thì (0s) — Bạn không hề đơn độc',
        message:
          'Mạng sống và sự an toàn của bạn là ưu tiên số 1. Đừng làm theo bất kỳ lời đe dọa nào và hãy giữ bình tĩnh hít thở sâu. Nếu đang gặp nguy hiểm trực tiếp hoặc có suy nghĩ tự hại, gọi ngay Tổng đài 111 (24/7) hoặc 113. Tổ Tư vấn sẽ nhận Báo động đỏ ngay khi hồ sơ hoàn tất.',
      };
    }
    return {
      isUrgent: false,
      headline: 'Trợ lý Sơ cứu 24/7 đang lắng nghe bạn (0s)',
      message:
        'Cảm ơn bạn đã dũng cảm chia sẻ. Lỗi không thuộc về bạn — hãy tạm hít sâu 4 giây, giữ 7 giây và thở ra chậm 8 giây trong lúc hệ thống xử lý ảnh OCR và phân tích AI.',
    };
  }

  window.SafeSchoolCommon = {
    RISK_META,
    STATUS_META,
    GRADE_META,
    initModernWebFallbacks,
    initThemeToggle,
    onThemeChange,
    announceSR,
    showToast,
    refreshIcons,
    formatDateTime,
    formatByteSize,
    setInlineAlert,
    attachImeSafeEnter,
    apiFetch,
    streamSseRequest,
    renderFormattedAssistantText,
    buildMessagesSignature,
    renderMessagesThread,
    openLightbox,
    computeInstantFirstAidClient,
  };
})();
