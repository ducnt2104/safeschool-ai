/* SafeSchool AI Service Worker (Zero-Sensitive-Data Static & First-Aid Cache) */
'use strict';

const CACHE_VERSION = 'safeschool-static-v8';
const STATIC_SHELL_URLS = [
  '/',
  '/index.html',
  '/styles.css',
  '/tailwind.css',
  '/theme-init.js',
  '/common.js',
  '/qr-offline.js',
  '/student.js',
  '/christmas.js',
  '/bgm.js',
  '/ocr-worker.js',
  '/manifest.json',
  '/favicon.svg',
  '/logo.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/vendor/lucide.min.js',
];

function isSensitiveOrDynamicPath(pathname) {
  return (
    pathname.startsWith('/api/') ||
    pathname === '/api' ||
    pathname.startsWith('/admin') ||
    pathname.startsWith('/counselor') ||
    pathname === '/healthz'
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_VERSION)
      .then((cache) =>
        Promise.allSettled(
          STATIC_SHELL_URLS.map((assetUrl) =>
            cache.add(new Request(assetUrl, { cache: 'reload' })).catch(() => null)
          )
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('safeschool-') && k !== CACHE_VERSION)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (!request || request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // TUYỆT ĐỐI KHÔNG cache API, Token ID, phiên Admin/Counselor hay SSE stream
  if (
    isSensitiveOrDynamicPath(url.pathname) ||
    url.searchParams.has('token') ||
    url.searchParams.has('pin') ||
    request.headers.get('accept') === 'text/event-stream'
  ) {
    event.respondWith(
      fetch(request).catch(
        () =>
          new Response(
            JSON.stringify({
              ok: false,
              code: 'OFFLINE',
              error: 'Thiết bị đang ngoại tuyến. Bạn vẫn có thể dùng Góc Bình Tĩnh & Sơ cứu Tâm lý cục bộ.',
            }),
            {
              status: 503,
              headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
              },
            }
          )
      )
    );
    return;
  }

  // Điều hướng trang học sinh: ưu tiên mạng, fallback cache offline để dùng Hộp Sơ cứu 0 đồng
  if (request.mode === 'navigate' && (url.pathname === '/' || url.pathname === '/index.html')) {
    event.respondWith(
      fetch(request)
        .then((networkRes) => {
          if (networkRes && networkRes.ok && networkRes.type === 'basic') {
            const copy = networkRes.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put('/index.html', copy)).catch(() => {});
          }
          return networkRes;
        })
        .catch(() => caches.match('/index.html'))
    );
    return;
  }

  // Tài nguyên tĩnh giao diện (CSS/JS/JSON/Icon): Cache-First theo versioned cache name (< 5ms, không bắn 304 ~480ms mỗi lần tải)
  event.respondWith(
    caches.open(CACHE_VERSION).then((cache) =>
      cache.match(request, { ignoreSearch: true }).then((cached) => {
        if (cached) {
          return cached;
        }
        return fetch(request)
          .then((networkRes) => {
            if (networkRes && networkRes.ok && networkRes.type === 'basic') {
              cache.put(request, networkRes.clone()).catch(() => {});
            }
            return networkRes;
          })
          .catch(() => cached || Response.error());
      })
    )
  );
});
