const CACHE = 'lirich-ops-v102';
const ASSETS = ['./', './index.html', './app.js', './manifest.json',
  './logo.png', './edo-logo-gold.png', './icon-gold-192.png', './icon-gold-512.png', './icon-gold-maskable-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)));
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

/* Network-first with cache fallback.
   ⚠⚠ Michelle, 1 Sep 2026: GitHub Pages serves index.html and app.js with
   `Cache-Control: max-age=600`. A plain fetch(e.request) HONOURS that, so for up to 10 minutes
   after a deploy the browser answered from its OWN http cache and this worker never reached the
   network — the driver kept seeing the old build no matter how many times the app was reopened.
   The app SHELL is therefore fetched with {cache:'reload'}, which forces a network revalidation
   and ignores the http cache. Everything else (photos etc.) keeps normal caching so mobile data
   is not wasted. */
const SHELL = /\/(index\.html|app\.js|app-beta\.js|rollout\.json|sw\.js)(\?|$)|\/$/;
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  /* v102 (9 Dec 2026): the worker used to cache EVERY GET, including the database calls - each
     ?changes=1&since=N is a new address, so thousands of entries (and an 11 MB ?state=1) piled up
     in the phone's cache. Database and map calls now go straight to the network; only the app's
     own files and stored photos are cached. */
  const u = new URL(e.request.url);
  if (u.origin !== self.location.origin && !/\/storage\/v1\/object\//.test(u.pathname)) return;
  const shell = SHELL.test(new URL(e.request.url).pathname);
  const req = shell ? new Request(e.request, { cache: 'reload' }) : e.request;
  e.respondWith(
    fetch(req)
      .then(res => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
        return res;
      })
      .catch(() => caches.match(e.request).then(r => r || caches.match('./index.html')))
  );
});
