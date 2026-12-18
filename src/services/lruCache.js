'use strict';

/**
 * Bộ nhớ đệm LRU kết hợp TTL trên RAM dùng Map (LRU O(1) + hết hạn lười & quét định kỳ).
 * Hỗ trợ dọn dẹp tự động với timer .unref() để không giữ tiến trình Node hoặc test runner.
 */
function createLruTtlCache({ maxEntries = 500, ttlMs = 15 * 60 * 1000, cleanupIntervalMs } = {}) {
  const safeMaxEntries = Number.isFinite(Number(maxEntries))
    ? Math.max(1, Math.floor(Number(maxEntries)))
    : 500;
  const safeTtlMs = Number.isFinite(Number(ttlMs))
    ? Math.max(0, Number(ttlMs))
    : 15 * 60 * 1000;

  const store = new Map();
  let hits = 0;
  let misses = 0;
  let sets = 0;
  let evictions = 0;
  let expirations = 0;

  function purgeExpired(now = Date.now()) {
    let removed = 0;
    for (const [key, entry] of store.entries()) {
      if (entry.expiresAt <= now) {
        store.delete(key);
        expirations += 1;
        removed += 1;
      }
    }
    return removed;
  }

  const resolvedCleanupMs =
    cleanupIntervalMs === 0 || cleanupIntervalMs === false
      ? 0
      : Number.isFinite(Number(cleanupIntervalMs)) && Number(cleanupIntervalMs) > 0
        ? Number(cleanupIntervalMs)
        : Math.max(1000, Math.min(60 * 1000, safeTtlMs > 0 ? safeTtlMs : 60 * 1000));

  let cleanupTimer = null;
  if (resolvedCleanupMs > 0) {
    cleanupTimer = setInterval(() => {
      purgeExpired(Date.now());
    }, resolvedCleanupMs);
    if (typeof cleanupTimer.unref === 'function') {
      cleanupTimer.unref();
    }
  }

  function get(key) {
    const entry = store.get(key);
    if (!entry) {
      misses += 1;
      return undefined;
    }
    const now = Date.now();
    if (entry.expiresAt <= now) {
      store.delete(key);
      expirations += 1;
      misses += 1;
      return undefined;
    }
    // Cập nhật vị trí LRU: xóa và chèn lại cuối Map
    store.delete(key);
    store.set(key, entry);
    hits += 1;
    return entry.value;
  }

  function set(key, value, customTtlMs) {
    const effectiveTtl =
      customTtlMs !== undefined && Number.isFinite(Number(customTtlMs))
        ? Math.max(0, Number(customTtlMs))
        : safeTtlMs;

    if (store.has(key)) {
      store.delete(key);
    }

    const now = Date.now();
    if (store.size >= safeMaxEntries) {
      purgeExpired(now);
    }
    while (store.size >= safeMaxEntries) {
      const oldestKey = store.keys().next().value;
      if (oldestKey === undefined) break;
      store.delete(oldestKey);
      evictions += 1;
    }

    store.set(key, {
      value,
      createdAt: now,
      expiresAt: now + effectiveTtl,
    });
    sets += 1;
    return api;
  }

  function has(key) {
    const entry = store.get(key);
    if (!entry) return false;
    if (entry.expiresAt <= Date.now()) {
      store.delete(key);
      expirations += 1;
      return false;
    }
    return true;
  }

  function del(key) {
    return store.delete(key);
  }

  function clear() {
    store.clear();
  }

  function size() {
    purgeExpired(Date.now());
    return store.size;
  }

  function stats() {
    purgeExpired(Date.now());
    return {
      size: store.size,
      maxEntries: safeMaxEntries,
      ttlMs: safeTtlMs,
      hits,
      misses,
      sets,
      evictions,
      expirations,
    };
  }

  function destroy() {
    if (cleanupTimer) {
      clearInterval(cleanupTimer);
      cleanupTimer = null;
    }
    store.clear();
  }

  const api = {
    get,
    set,
    has,
    delete: del,
    clear,
    size,
    stats,
    destroy,
  };

  return api;
}

module.exports = {
  createLruTtlCache,
};
