// Offline cache for the home-screen app. Scope is the folder this file is served from (/optcg_app_test/).
const VERSION = '106'; // the deploy workflow puts its run number here, so each deploy gets fresh shell caches
const SHELL = `shell-${VERSION}`;
const IMG = 'img-v1'; // card images: kept across versions
const DATA = 'data-v1'; // cards.json and prices.json: kept across versions, so a deploy that only changed code costs no data download
const CDN = 'cdn-v1'; // the scanner's text reader (~30 MB, version-pinned URLs): kept across versions, so it starts offline
const MAX_IMG = 4000; // shortcut: capped by count, since cross-origin (opaque) response sizes are unreadable

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) =>
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL && k !== IMG && k !== CDN && k !== DATA).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  ),
);

const put = (cache, req, res) => caches.open(cache).then((c) => c.put(req, res));
const timeout = (ms) => new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms));

// index.html: the network, so a new version shows on the next open; the cached copy when offline or slow.
async function page(req) {
  try {
    const res = await Promise.race([fetch(req.url, { cache: 'no-cache' }), timeout(3000)]); // no-cache: never an old page from the HTTP cache (Pages sends max-age=600)
    if (res.ok) put(SHELL, './', res.clone());
    return res;
  } catch {
    return (await caches.match('./')) || Response.error();
  }
}

// Hashed bundles never change: the cache, else the network.
async function cacheFirst(req, cache) {
  const hit = await caches.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok || res.type === 'opaque') {
    await put(cache, req, res.clone());
    if (cache === IMG) trim();
  }
  return res;
}

// cards.json and prices.json (the catalog and today's prices): the network, so new prices show on the first open after the
// daily build; the cached copy when offline or slow. no-cache = a cheap 304 when the file has not changed. A slow download
// keeps going in the background and is there next open.
async function dataFile(e) {
  const net = fetch(e.request.url, { cache: 'no-cache' }).then(async (res) => {
    if (res.ok) await put(DATA, e.request.url, res.clone());
    return res;
  });
  e.waitUntil(net.catch(() => {}));
  const hit = await caches.match(e.request.url, { cacheName: DATA });
  if (!hit) return net;
  return Promise.race([net.then((r) => (r.ok ? r : Promise.reject())), timeout(3000)]).catch(() => hit);
}

// history graphs and friends: answer from the cache at once, refresh it in the background.
async function staleWhileRevalidate(e) {
  const hit = await caches.match(e.request);
  const fresh = fetch(e.request).then((res) => (res.ok && put(SHELL, e.request, res.clone()), res));
  if (hit) {
    e.waitUntil(fresh.catch(() => {}));
    return hit;
  }
  return fresh;
}

let trimming = false;
async function trim() {
  if (trimming) return;
  trimming = true;
  const c = await caches.open(IMG);
  const keys = await c.keys(); // insertion order: oldest first
  await Promise.all(keys.slice(0, Math.max(0, keys.length - MAX_IMG)).map((k) => c.delete(k)));
  trimming = false;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const mine = url.origin === location.origin && url.pathname.startsWith(new URL(self.registration.scope).pathname);
  if (req.mode === 'navigate' && mine && !url.pathname.endsWith('.html')) return e.respondWith(page(req)); // other .html pages must not replace the cached app
  if (mine && url.pathname.includes('/_expo/')) return e.respondWith(cacheFirst(req, SHELL));
  if (mine && /\/(cards|prices)\.json$/.test(url.pathname)) return e.respondWith(dataFile(e));
  if (mine && url.pathname.endsWith('.json')) return e.respondWith(staleWhileRevalidate(e));
  if (url.hostname === 'cdn.jsdelivr.net' && /^\/npm\/(onnxruntime-web|@gutenye\/ocr-models)@/.test(url.pathname)) return e.respondWith(cacheFirst(req, CDN));
  if (req.destination === 'image' && url.hostname !== 'api.github.com') return e.respondWith(cacheFirst(req, IMG));
  // everything else (the GitHub API included) goes straight to the network
});

// Want-list price alerts, sent by scripts/alerts.py: {title, body, icon?, tag?, url?}. icon is a card picture the site hosts
// itself (img/...); other hosts' pictures are not used (iOS shows the app icon anyway).
self.addEventListener('push', (e) => {
  let d = {};
  try {
    d = e.data ? e.data.json() : {};
  } catch {
    d = { body: e.data.text() };
  }
  const scope = self.registration.scope;
  const icon = d.icon && new URL(d.icon, scope);
  e.waitUntil(
    self.registration.showNotification(d.title || 'OP Tracker', {
      body: d.body || '',
      icon: icon && icon.origin === location.origin ? icon.href : new URL('icon-192.png', scope).href,
      tag: d.tag || 'wants', // a newer alert replaces the older one instead of stacking
      data: { url: new URL(d.url || './?open=wants', scope).href },
    }),
  );
});

// Tapping the alert: bring the open app forward and show the want list there, else open the app on it.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = e.notification.data?.url || self.registration.scope;
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      const win = wins.find((w) => w.url.startsWith(self.registration.scope));
      if (!win) return self.clients.openWindow(url);
      win.postMessage({ open: new URL(url).searchParams.get('open') });
      return win.focus();
    }),
  );
});
