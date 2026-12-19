(() => {
  'use strict';

  const STORAGE_THEME = 'safeschool_theme';
  const STORAGE_COLOR_MODE = 'safeschool_color_mode';
  const STORAGE_UI_THEME = 'safeschool_ui_theme';
  const STORAGE_SNOW = 'safeschool_snow';
  const STORAGE_BGM_ENABLED = 'safeschool_bgm_enabled';
  const STORAGE_BGM_TRACK = 'safeschool_bgm_track';
  const STORAGE_BGM_VOLUME = 'safeschool_bgm_volume';

  const VALID_UI_THEMES = ['christmas', 'default', 'calm', 'midnight'];
  const VALID_BGM_TRACKS = ['christmas', 'piano', 'lofi_rain'];
  const loadedScriptPromises = new Map();

  function loadScriptOnce(src) {
    if (loadedScriptPromises.has(src)) return loadedScriptPromises.get(src);
    const p = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = () => resolve(true);
      s.onerror = () => {
        loadedScriptPromises.delete(src);
        reject(new Error(`Failed to load ${src}`));
      };
      document.head.appendChild(s);
    });
    loadedScriptPromises.set(src, p);
    return p;
  }

  function safeStorageGet(key, fallback = null) {
    try {
      const val = localStorage.getItem(key);
      return val === null ? fallback : val;
    } catch {
      return fallback;
    }
  }

  function safeStorageSet(key, value) {
    try {
      localStorage.setItem(key, String(value));
    } catch {
      // Ignore storage blocks
    }
  }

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
      data = { ok: false, error: 'Hệ thống đang bận, bạn vui lòng thử lại sau ít giây nhé.' };
    }

    if (!res.ok) {
      const err = new Error(data.error || 'Hệ thống đang bận, bạn vui lòng thử lại sau ít giây nhé.');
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
      let data = { error: 'Hệ thống đang bận, bạn vui lòng thử lại sau ít giây nhé.', code: 'STREAM_ERROR' };
      try {
        data = await res.json();
      } catch {
        // Keep status message
      }
      const err = new Error(data.error || 'Hệ thống đang bận, bạn vui lòng thử lại sau ít giây nhé.');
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
          ? 'Chưa có tin nhắn nào. Bạn có thể gửi lời nhắn ẩn danh để Thầy/Cô Tổ Tư vấn và Trợ lý hỗ trợ ngay.'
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
        defaultSender = 'Trợ lý Tâm lý 24/7';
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
    const mode = safeStorageGet(STORAGE_COLOR_MODE, null);
    if (mode === 'dark' || mode === 'light' || mode === 'system') return mode;
    const legacy = safeStorageGet(STORAGE_THEME, null);
    return legacy === 'dark' || legacy === 'light' ? legacy : 'system';
  }

  function getStoredUiTheme() {
    const t = safeStorageGet(STORAGE_UI_THEME, 'christmas');
    return VALID_UI_THEMES.includes(t) ? t : 'christmas';
  }

  function getStoredSnowEnabled() {
    const v = safeStorageGet(STORAGE_SNOW, '1');
    return v !== '0' && v !== 'false';
  }

  function getStoredBgmState() {
    const enabled = safeStorageGet(STORAGE_BGM_ENABLED, '0') === '1';
    const rawTrack = safeStorageGet(STORAGE_BGM_TRACK, 'christmas');
    const track = VALID_BGM_TRACKS.includes(rawTrack) ? rawTrack : 'christmas';
    const rawVol = Number.parseInt(String(safeStorageGet(STORAGE_BGM_VOLUME, '25')), 10);
    const volume = Number.isFinite(rawVol) ? Math.max(0, Math.min(100, rawVol)) : 25;
    return { enabled, track, volume };
  }

  function syncSnowEffect(uiTheme, snowEnabled) {
    const active = uiTheme === 'christmas' && snowEnabled;
    document.documentElement.setAttribute('data-snow', active ? '1' : '0');
    if (active) {
      loadScriptOnce('/christmas.js')
        .then(() => {
          if (document.documentElement.getAttribute('data-snow') === '1') {
            window.SafeSchoolSnow?.start?.();
          }
        })
        .catch(() => {});
    } else if (window.SafeSchoolSnow) {
      window.SafeSchoolSnow.stop();
    }
  }

  function applyTheme(storedPreference, explicitUiTheme = null, explicitSnow = null) {
    const colorMode =
      storedPreference === 'dark' || storedPreference === 'light' || storedPreference === 'system'
        ? storedPreference
        : getStoredTheme();
    const uiTheme =
      explicitUiTheme && VALID_UI_THEMES.includes(explicitUiTheme)
        ? explicitUiTheme
        : getStoredUiTheme();
    const snowEnabled = explicitSnow === null ? getStoredSnowEnabled() : Boolean(explicitSnow);

    const prefersDark = Boolean(
      window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
    );
    const isDark = colorMode === 'dark' || (colorMode !== 'light' && prefersDark);

    const root = document.documentElement;
    root.classList.toggle('dark', isDark);
    root.classList.toggle('light', !isDark);
    root.setAttribute('data-theme', uiTheme);
    root.setAttribute('data-color-mode', colorMode);

    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) {
      meta.content = colorMode === 'dark' || colorMode === 'light' ? colorMode : 'light dark';
    }

    const themeColorMeta = document.querySelector('meta[name="theme-color"]');
    if (themeColorMeta) {
      const colors = {
        christmas: isDark ? '#081512' : '#15803d',
        default: isDark ? '#0b1120' : '#0f766e',
        calm: isDark ? '#0d1821' : '#0f766e',
        midnight: isDark ? '#05070b' : '#1d4ed8',
      };
      themeColorMeta.content = colors[uiTheme] || '#15803d';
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

    syncSnowEffect(uiTheme, snowEnabled);
    syncSettingsDialogControls();

    for (const cb of themeChangeCallbacks) {
      try {
        cb(isDark, uiTheme);
      } catch {
        // Ignore callback errors
      }
    }
  }

  function syncSettingsDialogControls() {
    const colorMode = getStoredTheme();
    const uiTheme = getStoredUiTheme();
    const snowEnabled = getStoredSnowEnabled();
    const bgm = getStoredBgmState();

    for (const btn of document.querySelectorAll('[data-setting-color-mode]')) {
      const active = btn.getAttribute('data-setting-color-mode') === colorMode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }

    for (const card of document.querySelectorAll('[data-setting-theme]')) {
      const active = card.getAttribute('data-setting-theme') === uiTheme;
      card.classList.toggle('is-active', active);
      card.setAttribute('aria-pressed', String(active));
    }

    const snowToggle = document.getElementById('setting-snow-toggle');
    if (snowToggle) {
      snowToggle.checked = snowEnabled;
      snowToggle.disabled = uiTheme !== 'christmas';
    }
    const snowHint = document.getElementById('setting-snow-hint');
    if (snowHint) {
      snowHint.textContent =
        uiTheme === 'christmas'
          ? 'Chuyển động mượt mà, nhẹ pin (tự tạm dừng khi chuyển trang).'
          : 'Chỉ áp dụng khi chọn bộ giao diện Giáng sinh.';
    }

    const bgmToggle = document.getElementById('setting-bgm-toggle');
    if (bgmToggle) {
      bgmToggle.checked = bgm.enabled;
    }

    for (const radio of document.querySelectorAll('input[name="setting_bgm_track"]')) {
      radio.checked = radio.value === bgm.track;
    }

    const volSlider = document.getElementById('setting-bgm-volume');
    const volLabel = document.getElementById('setting-bgm-volume-label');
    if (volSlider) volSlider.value = String(bgm.volume);
    if (volLabel) volLabel.textContent = `${bgm.volume}%`;

    const quickBgmBtn = document.getElementById('btn-bgm-quick');
    if (quickBgmBtn) {
      quickBgmBtn.hidden = !bgm.enabled;
      quickBgmBtn.setAttribute('aria-pressed', String(Boolean(window.SafeSchoolBGM?.isPlaying?.())));
    }
  }

  async function applyBgmSettings({ startIfEnabled = true } = {}) {
    const bgm = getStoredBgmState();
    syncSettingsDialogControls();
    if (!bgm.enabled) {
      window.SafeSchoolBGM?.stop?.();
      syncSettingsDialogControls();
      return;
    }
    if (!startIfEnabled) return;
    try {
      await loadScriptOnce('/bgm.js');
      if (getStoredBgmState().enabled && window.SafeSchoolBGM) {
        if (window.SafeSchoolBGM.isPlaying()) {
          window.SafeSchoolBGM.setTrack(bgm.track);
          window.SafeSchoolBGM.setVolume(bgm.volume);
        } else {
          window.SafeSchoolBGM.start(bgm.track, bgm.volume);
        }
      }
      syncSettingsDialogControls();
    } catch {
      // Ignore audio load errors
    }
  }

  function stopAllAmbientEffects() {
    safeStorageSet(STORAGE_BGM_ENABLED, '0');
    window.SafeSchoolBGM?.stop?.();
    window.SafeSchoolSnow?.stop?.();
    syncSettingsDialogControls();
  }

  function initSettingsControls() {
    const settingsBtn = document.getElementById('btn-settings-open');
    const settingsDialog = document.getElementById('settings-dialog');
    if (settingsBtn && settingsDialog) {
      settingsBtn.addEventListener('click', () => {
        syncSettingsDialogControls();
        if (!settingsDialog.open) settingsDialog.showModal();
      });
    }

    for (const btn of document.querySelectorAll('[data-setting-color-mode]')) {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-setting-color-mode');
        if (!['dark', 'light', 'system'].includes(mode)) return;
        safeStorageSet(STORAGE_COLOR_MODE, mode);
        if (mode === 'dark' || mode === 'light') {
          safeStorageSet(STORAGE_THEME, mode);
        } else {
          try {
            localStorage.removeItem(STORAGE_THEME);
          } catch {}
        }
        applyTheme(mode);
        const msg =
          mode === 'dark'
            ? 'Đã chọn Chế độ Tối.'
            : mode === 'light'
              ? 'Đã chọn Chế độ Sáng.'
              : 'Đã chuyển chế độ màu theo thiết bị.';
        announceSR(msg);
      });
    }

    for (const card of document.querySelectorAll('[data-setting-theme]')) {
      card.addEventListener('click', () => {
        const nextUiTheme = card.getAttribute('data-setting-theme');
        if (!VALID_UI_THEMES.includes(nextUiTheme)) return;
        safeStorageSet(STORAGE_UI_THEME, nextUiTheme);
        applyTheme(getStoredTheme(), nextUiTheme);
        announceSR(`Đã đổi giao diện sang ${card.textContent.trim()}.`);
      });
    }

    const snowToggle = document.getElementById('setting-snow-toggle');
    snowToggle?.addEventListener('change', () => {
      const enabled = Boolean(snowToggle.checked);
      safeStorageSet(STORAGE_SNOW, enabled ? '1' : '0');
      applyTheme(getStoredTheme(), getStoredUiTheme(), enabled);
    });

    const bgmToggle = document.getElementById('setting-bgm-toggle');
    bgmToggle?.addEventListener('change', () => {
      const enabled = Boolean(bgmToggle.checked);
      safeStorageSet(STORAGE_BGM_ENABLED, enabled ? '1' : '0');
      applyBgmSettings({ startIfEnabled: true });
      announceSR(enabled ? 'Đã bật nhạc nền thư giãn.' : 'Đã tắt nhạc nền.');
    });

    for (const radio of document.querySelectorAll('input[name="setting_bgm_track"]')) {
      radio.addEventListener('change', () => {
        if (!radio.checked || !VALID_BGM_TRACKS.includes(radio.value)) return;
        safeStorageSet(STORAGE_BGM_TRACK, radio.value);
        if (!getStoredBgmState().enabled) {
          safeStorageSet(STORAGE_BGM_ENABLED, '1');
        }
        applyBgmSettings({ startIfEnabled: true });
      });
    }

    const volSlider = document.getElementById('setting-bgm-volume');
    volSlider?.addEventListener('input', () => {
      const vol = Math.max(0, Math.min(100, Number.parseInt(volSlider.value, 10) || 0));
      safeStorageSet(STORAGE_BGM_VOLUME, vol);
      const volLabel = document.getElementById('setting-bgm-volume-label');
      if (volLabel) volLabel.textContent = `${vol}%`;
      if (window.SafeSchoolBGM?.isPlaying?.()) {
        window.SafeSchoolBGM.setVolume(vol);
      }
    });

    const quickBgmBtn = document.getElementById('btn-bgm-quick');
    quickBgmBtn?.addEventListener('click', () => {
      const bgm = getStoredBgmState();
      if (bgm.enabled && window.SafeSchoolBGM?.isPlaying?.()) {
        safeStorageSet(STORAGE_BGM_ENABLED, '0');
        applyBgmSettings({ startIfEnabled: false });
        showToast('Đã tắt nhạc nền.', 'default');
      } else {
        safeStorageSet(STORAGE_BGM_ENABLED, '1');
        applyBgmSettings({ startIfEnabled: true });
      }
    });

    const settingsTourBtn = document.getElementById('btn-settings-start-tour');
    settingsTourBtn?.addEventListener('click', () => {
      if (settingsDialog?.open) settingsDialog.close();
      document.getElementById('btn-start-tour')?.click();
    });

    // Tuân thủ Autoplay Policy: nếu học sinh đã bật nhạc ở phiên trước, chỉ phát sau chạm đầu tiên (và tự resume nếu Safari treo AudioContext)
    if (getStoredBgmState().enabled) {
      const resumeOnGesture = () => {
        window.removeEventListener('pointerdown', resumeOnGesture);
        window.removeEventListener('keydown', resumeOnGesture);
        if (getStoredBgmState().enabled && !window.SafeSchoolBGM?.isPlaying?.()) {
          applyBgmSettings({ startIfEnabled: true });
        } else {
          window.SafeSchoolBGM?.resumeIfSuspended?.();
        }
      };
      window.addEventListener('pointerdown', resumeOnGesture, { once: true, passive: true });
      window.addEventListener('keydown', resumeOnGesture, { once: true, passive: true });
    }
    window.addEventListener(
      'pointerdown',
      () => {
        window.SafeSchoolBGM?.resumeIfSuspended?.();
      },
      { passive: true }
    );
  }

  function initThemeToggle() {
    applyTheme(getStoredTheme(), getStoredUiTheme(), getStoredSnowEnabled());
    initSettingsControls();

    const toggleBtn = document.getElementById('btn-theme-toggle');
    if (toggleBtn) {
      toggleBtn.addEventListener('click', () => {
        const currentlyDark = document.documentElement.classList.contains('dark');
        const nextTheme = currentlyDark ? 'light' : 'dark';
        safeStorageSet(STORAGE_COLOR_MODE, nextTheme);
        safeStorageSet(STORAGE_THEME, nextTheme);
        applyTheme(nextTheme);
        announceSR(
          nextTheme === 'dark' ? 'Đã chuyển sang chế độ Tối.' : 'Đã chuyển sang chế độ Sáng.'
        );
      });
    }

    if (window.matchMedia) {
      const media = window.matchMedia('(prefers-color-scheme: dark)');
      const onOsChange = () => {
        if (getStoredTheme() === 'system') applyTheme('system');
      };
      if (typeof media.addEventListener === 'function') {
        media.addEventListener('change', onOsChange);
      }
    }

    window.addEventListener('storage', (event) => {
      if (
        [
          STORAGE_THEME,
          STORAGE_COLOR_MODE,
          STORAGE_UI_THEME,
          STORAGE_SNOW,
          STORAGE_BGM_ENABLED,
          STORAGE_BGM_TRACK,
          STORAGE_BGM_VOLUME,
        ].includes(event.key)
      ) {
        applyTheme(getStoredTheme(), getStoredUiTheme(), getStoredSnowEnabled());
        if (!getStoredBgmState().enabled) {
          window.SafeSchoolBGM?.stop?.();
        } else if (window.SafeSchoolBGM?.isPlaying?.()) {
          const synced = getStoredBgmState();
          window.SafeSchoolBGM.setTrack(synced.track);
          window.SafeSchoolBGM.setVolume(synced.volume);
        }
      }
    });
  }

  const CLIENT_URGENT_RE =
    /(?:^|[^\p{L}\p{N}])(?:tự\s+(?:tử|sát|hại|làm\s+hại)|tu\s+(?:tu|sat|hai|lam\s+hai)|rạch\s+tay|rach\s+tay|cắt\s+(?:cổ\s+)?tay|cat\s+(?:co\s+)?tay|muốn\s+(?:chết|biến\s+mất)|muon\s+(?:chet|bien\s+mat)|không\s+(?:muốn|nên)\s+sống|khong\s+(?:muon|nen)\s+song|nhảy\s+(?:lầu|cầu|sông)|nhay\s+(?:lau|cau|song)|uống\s+thuốc\s+(?:sâu|ngủ)|uong\s+thuoc\s+(?:sau|ngu)|kết\s+thúc\s+cuộc\s+đời|ket\s+thuc\s+cuoc\s+doi|đi\s+chết\s+đi|di\s+chet\s+di|giết|giet\s+(?:m|mày|may|nó|no|chết|chet|em)|chém|chem\s+(?:mày|may|chết|chet)|đâm\s+(?:chết|cho|mày)|cầm\s+dao|cam\s+dao|đập(?!\s+(?:hộp|bóng|muỗi))|dap\s+(?:m|mày|may|nó|no|chết|chet|vỡ\s+mặt|vo\s+mat|nhập\s+viện)|đấm\s+(?:vỡ\s+mồm|vỡ\s+mặt|chết)|tát\s+(?:cho\s+)?vỡ\s+mồm|đánh\s+(?:hội\s+đồng|mày|m|tao|nó|chết|vỡ\s+mồm|vỡ\s+mặt|nhập\s+viện)|danh\s+(?:hoi\s+dong|may|m|no|chet|vo\s+mom|vo\s+mat|nhap\s+vien)|chặn\s+(?:đường|đánh|ngoài\s+cổng|cổng)|chan\s+(?:duong|danh|ngoai\s+cong|cong)|trả\s+giá|tra\s+gia|biết\s+tay\s+(?:tao|t)|biet\s+tay\s+(?:tao|t)|dọa\s+(?:đánh|giết)|doa\s+(?:danh|giet)|hành\s+hung|hanh\s+hung|tống\s+tiền|tong\s+tien|ảnh\s+(?:nóng|nhạy\s+cảm)|clip\s+nóng|tung\s+(?:ảnh|clip)|suicide|kill\s+myself|self\s+harm|blackmail)(?=$|[^\p{L}\p{N}])/iu;

  /**
   * Phản hồi Sơ cứu Tâm lý Tức thì phía Client (0ms - không phải chờ mạng).
   */
  function computeInstantFirstAidClient(rawText) {
    const nfc = String(rawText || '').normalize('NFC').toLowerCase();
    const isUrgent = Boolean(nfc.trim()) && CLIENT_URGENT_RE.test(nfc);
    if (isUrgent) {
      return {
        isUrgent: true,
        headline: 'Hỗ trợ khẩn cấp tức thì — Bạn không hề đơn độc',
        message:
          'Mạng sống và sự an toàn của bạn là ưu tiên số 1. Đừng làm theo bất kỳ lời đe dọa nào và hãy giữ bình tĩnh hít thở sâu. Nếu đang gặp nguy hiểm trực tiếp hoặc có suy nghĩ tự hại, gọi ngay Tổng đài 111 (24/7) hoặc 113. Tổ Tư vấn sẽ nhận báo động đỏ ngay khi hồ sơ được gửi.',
      };
    }
    return {
      isUrgent: false,
      headline: 'Trợ lý tâm lý 24/7 đang lắng nghe bạn',
      message:
        'Cảm ơn bạn đã dũng cảm chia sẻ. Lỗi không thuộc về bạn — hãy tạm hít sâu 4 giây, giữ 7 giây và thở ra chậm 8 giây trong lúc hệ thống đọc nội dung và xem xét thông tin.',
    };
  }

  window.SafeSchoolCommon = {
    RISK_META,
    STATUS_META,
    GRADE_META,
    initModernWebFallbacks,
    initThemeToggle,
    onThemeChange,
    stopAllAmbientEffects,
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
