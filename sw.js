/* 轻词提词器 Service Worker - 整版资源摘要校验 + 缓存优先 + 作用域隔离 */
const CACHE_PREFIX = 'liteprompter-';
const CACHE_VERSION = 'v1.7.6';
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

const CORE_HASHES = {
  "./": "33a2cdad7da1fad74dd11a9ff6b2f2a401753daa671ccb669c0ab3b0d8c36046",
  "./index.html": "33a2cdad7da1fad74dd11a9ff6b2f2a401753daa671ccb669c0ab3b0d8c36046",
  "./manifest.webmanifest": "458ab89309e7599382f66d78b9015f44b755ee4db40d0a787cf3bdefc23513d5",
  "./css/styles.css": "5ac3d33b1927dfd0210094600bde481ddfebaf1a9e769488aa054cf90665420c",
  "./js/storage.js": "e29a0c7e5f07d9de2c9c9d5a1e80171ef9cd9a16252791c40ddf57c5d126e408",
  "./js/parser.js": "9017258bb075869e4e8b95f3542b6eda9d0611940c52cd7422081b691ba032a5",
  "./js/docx.js": "5e849acc78b088d9a9f4b5013c720e5a1dd19cd16a41b4a171b755d4e9160752",
  "./js/prompter.js": "db1f58eb31e870cbca50accb7f7ed803229786dcc7c5355d429328bbbc398f61",
  "./js/app.js": "bbb23cc055a030208d2a3dec9730b49ae50d0bd9f0fd5528d4601b62a5eb7620",
  "./assets/icon.svg": "6da03c0d66b313079b2e10bb18fd9ebf6d2e42c918611f99d663435293e02e26",
  "./assets/icon-180.png": "f50627629eac2cc1becd8e1d5ee63f1446d9cce267e755edea4fe07a3437811c",
  "./assets/icon-192.png": "3b9867bf9dbd4450f788492644dfa7e27527dce2ee3f106f4aca353f4b7da637",
  "./assets/icon-512.png": "f8b4eb6f98301916c3facf5a9ddde5a3bc451879edb63aa9f6e5f28a60501ede"
};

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

async function matchesRelease(url, response) {
  if (!isValidResponseForPath(new URL(url, self.registration.scope).pathname, response)) return false;
  const bytes = url.endsWith('.png') ? await response.arrayBuffer()
    : new TextEncoder().encode((await response.text()).replace(/\r\n/g, '\n'));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  return hash === CORE_HASHES[url];
}

self.addEventListener('install', event => {
  // 全部资源校验通过后才写新版本缓存，安装中断时旧 worker 继续服务。
  event.waitUntil((async () => {
    const resources = await Promise.all(CORE_ASSETS.map(async url => {
      const response = await fetch(new URL(url, self.registration.scope), { cache: 'reload' });
      if (!await matchesRelease(url, response.clone())) throw new Error('资源版本不一致 ' + url);
      return [url, response];
    }));
    const cache = await caches.open(CACHE_NAME);
    await Promise.all(resources.map(([url, response]) => cache.put(url, response)));
    await self.skipWaiting();
  })());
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

async function recoverMissingAsset(req, reqUrl, isNav, path) {
  const assetKey = isNav ? (CORE_HASHES[path] ? path : './index.html') : path;
  if (!CORE_HASHES[assetKey]) return Response.error();
  try {
    const netRes = await fetch(new URL(assetKey, self.registration.scope), { cache: 'reload' });
    if (!netRes || !netRes.ok) return Response.error();
    if (await matchesRelease(assetKey, netRes.clone())) {
      try {
        const cache = await caches.open(CACHE_NAME);
        await cache.put(assetKey, netRes.clone());
        if (assetKey === './index.html' && CORE_HASHES['./']) {
          await cache.put('./', netRes.clone());
        }
      } catch (_) {}
      return netRes;
    }
    // 摘要不匹配说明服务端存在跨版更新或部署中断：触发整版 SW 更新检查，绝不将跨版本单个资源交给当前旧页混跑
    if (self.registration && typeof self.registration.update === 'function') {
      self.registration.update().catch(() => {});
    }
    return Response.error();
  } catch (_) {
    return Response.error();
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const reqUrl = new URL(req.url);
  if (reqUrl.origin !== self.location.origin) return;

  const scopeUrl = new URL(self.registration.scope);
  if (!reqUrl.pathname.startsWith(scopeUrl.pathname)) return;

  const isNav = isNavigationRequest(req);
  const path = './' + reqUrl.pathname.slice(scopeUrl.pathname.length);
  if (!isNav && !CORE_ASSETS.includes(path)) return;
  const cleanReq = new Request(reqUrl.origin + reqUrl.pathname);
  event.respondWith(
    matchFromCache(cleanReq, reqUrl, isNav).then((cached) => {
      if (cached) return cached;
      return recoverMissingAsset(cleanReq, reqUrl, isNav, path);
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
          return cache.match(url, { ignoreSearch: url === './' }).then((res) =>
            res ? matchesRelease(url, res) : false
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
