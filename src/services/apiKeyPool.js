'use strict';

/**
 * Bộ quản lý xoay vòng API Key thông minh (Round-Robin + Cooldown + Failover tức thì).
 * Đọc danh sách từ GEMINI_API_KEYS phân cách bởi dấu ';', tự loại bỏ dấu ngoặc kép thừa & khoảng trắng.
 */

const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_INVALID_KEY_COOLDOWN_MS = 15 * 60 * 1000;

function stripWrappingQuotes(str) {
  let out = String(str || '').trim();
  while (
    (out.startsWith('"') && out.endsWith('"')) ||
    (out.startsWith("'") && out.endsWith("'"))
  ) {
    out = out.slice(1, -1).trim();
  }
  return out;
}

function parseGeminiApiKeys(rawKeysValue, fallbackSingleKey = '') {
  const rawPrimary = stripWrappingQuotes(rawKeysValue);
  const rawFallback = stripWrappingQuotes(fallbackSingleKey);
  const combined = rawPrimary || rawFallback;
  if (!combined) return [];

  const seen = new Set();
  const keys = [];
  for (const part of combined.split(';')) {
    const cleaned = stripWrappingQuotes(part)
      .replace(/^["']+/, '')
      .replace(/["']+$/, '')
      .trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    keys.push(cleaned);
  }
  return keys;
}

function isKeyRotationError(error) {
  const status = Number(error?.status || error?.statusCode || 0);
  const msg = String(error?.message || '').toLowerCase();
  return (
    status === 429 ||
    status === 403 ||
    status === 401 ||
    msg.includes('resource_exhausted') ||
    msg.includes('too many requests') ||
    msg.includes('quota') ||
    msg.includes('rate limit') ||
    msg.includes('rate_limit') ||
    msg.includes('api_key_invalid') ||
    msg.includes('api key not valid') ||
    msg.includes('permission_denied') ||
    msg.includes('billing')
  );
}

function getCooldownDurationMs(error) {
  const status = Number(error?.status || error?.statusCode || 0);
  const msg = String(error?.message || '').toLowerCase();
  if (
    status === 401 ||
    status === 403 ||
    msg.includes('api_key_invalid') ||
    msg.includes('api key not valid') ||
    msg.includes('permission_denied')
  ) {
    return DEFAULT_INVALID_KEY_COOLDOWN_MS;
  }
  return DEFAULT_RATE_LIMIT_COOLDOWN_MS;
}

function createApiKeyPool(keysOrRaw, options = {}) {
  let keys = Array.isArray(keysOrRaw)
    ? parseGeminiApiKeys(keysOrRaw.join(';'))
    : parseGeminiApiKeys(keysOrRaw, options.fallbackSingleKey || '');

  const cooldownUntil = new Map();
  const usageStats = new Map();
  let cursor = 0;

  function setKeys(nextKeysOrRaw, fallback = '') {
    keys = Array.isArray(nextKeysOrRaw)
      ? parseGeminiApiKeys(nextKeysOrRaw.join(';'))
      : parseGeminiApiKeys(nextKeysOrRaw, fallback);
    cursor = 0;
  }

  function hasKeys() {
    return keys.length > 0;
  }

  function markKeyCooldown(apiKey, durationMs = DEFAULT_RATE_LIMIT_COOLDOWN_MS, reason = '') {
    if (!apiKey) return;
    cooldownUntil.set(apiKey, Date.now() + Math.max(1000, durationMs));
    const stat = usageStats.get(apiKey) || { uses: 0, failures: 0, lastError: null };
    stat.failures += 1;
    stat.lastError = reason || 'cooldown';
    usageStats.set(apiKey, stat);
  }

  function clearCooldown(apiKey) {
    cooldownUntil.delete(apiKey);
  }

  function acquireNextKey(excludeKeys = new Set()) {
    if (keys.length === 0) return null;
    const now = Date.now();

    // Lượt 1: Tìm key đang hoạt động (không cooldown, chưa bị loại trong request hiện tại) theo Round-Robin
    for (let offset = 0; offset < keys.length; offset += 1) {
      const idx = (cursor + offset) % keys.length;
      const candidate = keys[idx];
      if (excludeKeys.has(candidate)) continue;
      if ((cooldownUntil.get(candidate) || 0) <= now) {
        cursor = (idx + 1) % keys.length;
        const stat = usageStats.get(candidate) || { uses: 0, failures: 0, lastError: null };
        stat.uses += 1;
        usageStats.set(candidate, stat);
        return candidate;
      }
    }

    // Lượt 2: Nếu tất cả key đều đang cooldown, chọn key có thời gian hết cooldown sớm nhất (tránh treo hệ thống)
    let bestKey = null;
    let earliestUntil = Infinity;
    for (let offset = 0; offset < keys.length; offset += 1) {
      const idx = (cursor + offset) % keys.length;
      const candidate = keys[idx];
      if (excludeKeys.has(candidate)) continue;
      const until = cooldownUntil.get(candidate) || 0;
      if (until < earliestUntil) {
        earliestUntil = until;
        bestKey = candidate;
      }
    }
    if (bestKey) {
      cursor = (keys.indexOf(bestKey) + 1) % keys.length;
    }
    return bestKey;
  }

  /**
   * Thực thi tác vụ AI với cơ chế tự động luân phiên & xoay key tức thì khi gặp lỗi quota/429/403.
   */
  async function executeWithRotation(taskFn, { canRetryOnError } = {}) {
    if (keys.length === 0) {
      const err = new Error('Chưa cấu hình GEMINI_API_KEYS trên máy chủ.');
      err.code = 'MISSING_API_KEY';
      err.status = 503;
      throw err;
    }

    const triedKeys = new Set();
    let lastError;

    for (let attempt = 0; attempt < keys.length; attempt += 1) {
      const apiKey = acquireNextKey(triedKeys);
      if (!apiKey) break;
      triedKeys.add(apiKey);

      try {
        const result = await taskFn(apiKey, { attempt, totalKeys: keys.length });
        // Khôi phục trạng thái nếu key vừa thành công
        if (cooldownUntil.has(apiKey)) {
          cooldownUntil.delete(apiKey);
        }
        return result;
      } catch (error) {
        lastError = error;
        const shouldRotate = isKeyRotationError(error);
        if (shouldRotate) {
          markKeyCooldown(apiKey, getCooldownDurationMs(error), error.message);
        }
        const allowedToRetry =
          typeof canRetryOnError === 'function' ? canRetryOnError(error) : true;
        if (!shouldRotate || !allowedToRetry || attempt === keys.length - 1) {
          throw error;
        }
      }
    }

    throw lastError;
  }

  function maskApiKey(apiKey) {
    const raw = String(apiKey || '').trim();
    if (!raw) return '****';
    if (raw.length <= 4) return '*'.repeat(raw.length);
    if (raw.length <= 8) return `${raw.slice(0, 2)}...${raw.slice(-2)}`;
    return `${raw.slice(0, 4)}...${raw.slice(-4)}`;
  }

  function getPoolStatus() {
    const now = Date.now();
    let activeKeys = 0;
    let coolingDownKeys = 0;
    for (const k of keys) {
      if ((cooldownUntil.get(k) || 0) <= now) {
        activeKeys += 1;
      } else {
        coolingDownKeys += 1;
      }
    }
    return {
      totalKeys: keys.length,
      activeKeys,
      coolingDownKeys,
    };
  }

  function getDetailedPoolStatus() {
    const now = Date.now();
    return keys.map((k, idx) => {
      const until = cooldownUntil.get(k) || 0;
      const isCoolingDown = until > now;
      const stat = usageStats.get(k) || { uses: 0, failures: 0, lastError: null };
      return {
        index: idx + 1,
        maskedKey: maskApiKey(k),
        status: isCoolingDown ? 'cooldown' : 'active',
        uses: Number(stat.uses || 0),
        failures: Number(stat.failures || 0),
        lastError: stat.lastError || null,
        cooldownRemainingSec: isCoolingDown ? Math.max(1, Math.ceil((until - now) / 1000)) : 0,
      };
    });
  }

  return {
    setKeys,
    hasKeys,
    acquireNextKey,
    markKeyCooldown,
    clearCooldown,
    executeWithRotation,
    getPoolStatus,
    getDetailedPoolStatus,
    getKeyCount: () => keys.length,
  };
}

module.exports = {
  parseGeminiApiKeys,
  isKeyRotationError,
  createApiKeyPool,
};
