/* 轻词提词器 Service Worker - 严格内容类型校验 + 智能竞速超时 + 作用域隔离 */
const CACHE_PREFIX = 'liteprompter-';
const CACHE_VERSION = 'v1.5.5';
const NETWORK_TIMEOUT_WITH_CACHE_MS = 1500;
const NETWORK_TIMEOUT_NO_CACHE_MS = 20000;

const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/styles.css',
  './js/storage.js',
  './js/parser.js',
  './js/docx.js',
  './js/prompter.js',
  './js/app.js',
  './assets/icon.svg',
  './assets/icon-180.png',
  './assets/icon-192.png',
  './assets/icon-512.png'
];

function computeScopeKey() {
  const scope = (self.registration && self.registration.scope) || self.location.origin + '/';
  let hash = 0;
  for (let i = 0; i < scope.length; i++) {
    hash = ((hash << 5) - hash + scope.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36);
}

const SCOPE_KEY = computeScopeKey();
const CACHE_SCOPE_PREFIX = CACHE_PREFIX + SCOPE_KEY + '-';
const CACHE_NAME = CACHE_SCOPE_PREFIX + CACHE_VERSION;

/**
 * 校验响应的 Content-Type 是否与目标资源后缀匹配，
 * 防止托管站点对缺失的 .js/.css 返回 200 HTML 污染离线缓存。
 */
function isValidResponseForPath(pathname, response) {
  if (!response || !response.ok) return false;
  const ct = (response.headers.get('content-type') || '').toLowerCase();
  const path = String(pathname || '').toLowerCase();

  if (path.endsWith('.js')) {
    return (ct.includes('javascript') || ct.includes('ecmascript')) && !ct.includes('text/html');
  }
  if (path.endsWith('.css')) {
    return ct.includes('text/css') && !ct.includes('text/html');
  }
  if (path.endsWith('.webmanifest') || path.endsWith('.json')) {
    return (ct.includes('json') || ct.includes('manifest')) && !ct.includes('text/html');
  }
  if (path.endsWith('.svg')) {
    return ct.includes('image/svg') && !ct.includes('text/html');
  }
  if (path.endsWith('.png')) {
    return ct.includes('image/png') && !ct.includes('text/html');
  }
  if (path.endsWith('/') || path.endsWith('.html')) {
    return ct.includes('text/html');
  }
  return !ct.includes('text/html');
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all(
        CORE_ASSETS.map((url) => {
          const resolved = new URL(url, self.registration.scope);
          return fetch(new Request(url, { cache: 'reload' })).then((res) => {
            if (!isValidResponseForPath(resolved.pathname, res)) {
              throw new Error('Invalid content-type for precache: ' + url);
            }
            return cache.put(url, res);
          });
        })
      )
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_SCOPE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

function isNavigationRequest(request) {
  if (request.mode === 'navigate') return true;
  const accept = request.headers.get('accept') || '';
  return accept.includes('text/html');
}

function getNormalizedCacheKey(req, reqUrl) {
  if (!reqUrl.search) return req;
  if (reqUrl.pathname.endsWith('/') || reqUrl.pathname.endsWith('/index.html')) {
    return new Request(reqUrl.origin + reqUrl.pathname);
  }
  return null;
}

function fetchWithTimeout(req, timeoutMs) {
  if (typeof AbortController === 'undefined') {
    return fetch(req);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(req, { signal: controller.signal }).finally(() => clearTimeout(timer));
}

function matchFromCache(req, reqUrl, isNav) {
  return caches.open(CACHE_NAME).then((cache) =>
    cache.match(req, { ignoreSearch: isNav }).then((cached) => {
      if (cached && isValidResponseForPath(reqUrl.pathname, cached)) return cached;
      if (isNav) {
        return cache.match('./index.html', { ignoreSearch: true }).then((fb) =>
          fb && isValidResponseForPath('/index.html', fb) ? fb : null
        );
      }
      return null;
    })
  );
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const reqUrl = new URL(req.url);
  if (reqUrl.origin !== self.location.origin) return;

  const scopeUrl = new URL(self.registration.scope);
  if (!reqUrl.pathname.startsWith(scopeUrl.pathname)) return;

  const isNav = isNavigationRequest(req);
  const cacheKey = getNormalizedCacheKey(req, reqUrl);

  event.respondWith(
    // 先探测本地是否存在有效缓存：有缓存时用 1.5s 短超时竞速，无缓存时保留长超时避免慢网被掐断
    matchFromCache(req, reqUrl, isNav).then((cached) => {
      const timeoutMs = cached ? NETWORK_TIMEOUT_WITH_CACHE_MS : NETWORK_TIMEOUT_NO_CACHE_MS;

      return fetchWithTimeout(req, timeoutMs)
        .then((fresh) => {
          if (fresh && fresh.ok && fresh.type === 'basic' && isValidResponseForPath(reqUrl.pathname, fresh)) {
            if (cacheKey) {
              const copy = fresh.clone();
              event.waitUntil(
                caches.open(CACHE_NAME)
                  .then((cache) => cache.put(cacheKey, copy))
                  .catch(() => {})
              );
            }
            return fresh;
          }

          // 服务端返回 5xx 或非法的 Content-Type（如脚本返回 HTML）时，优先回退有效缓存
          if (cached && (!fresh || fresh.status >= 500 || !isValidResponseForPath(reqUrl.pathname, fresh))) {
            return cached;
          }
          return fresh;
        })
        .catch(() => cached || Response.error());
    })
  );
});

self.addEventListener('message', (event) => {
  if (!event.data || event.data.type !== 'CHECK_OFFLINE_READY') return;
  const port = event.ports && event.ports[0];
  if (!port) return;

  const checkPromise = caches.open(CACHE_NAME)
    .then((cache) =>
      Promise.all(
        CORE_ASSETS.map((url) => {
          const resolved = new URL(url, self.registration.scope);
          return cache.match(url, { ignoreSearch: url === './' }).then((res) =>
            Boolean(res && isValidResponseForPath(resolved.pathname, res))
          );
        })
      )
    )
    .then((validFlags) => {
      const missingCount = validFlags.filter((ok) => !ok).length;
      port.postMessage({
        type: 'OFFLINE_STATUS',
        ready: missingCount === 0,
        version: CACHE_VERSION,
        cacheName: CACHE_NAME,
        missingCount: missingCount
      });
    })
    .catch(() => {
      port.postMessage({
        type: 'OFFLINE_STATUS',
        ready: false,
        version: CACHE_VERSION,
        missingCount: CORE_ASSETS.length
      });
    });

  if (typeof event.waitUntil === 'function') {
    event.waitUntil(checkPromise);
  }
});
