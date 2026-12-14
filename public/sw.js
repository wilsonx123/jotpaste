/* Minimal app-shell service worker: instant loads and offline access.
   Data itself lives in IndexedDB, not in the cache.
   App files are network-first so a new deployment shows up immediately;
   the cache is only used as an offline fallback. */
const CACHE = 'jotpaste-shell-v2';
const SHELL = ['./', './index.html', './styles.css', './app.js', './favicon.svg', './manifest.webmanifest'];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE)
      .then(cache => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    Promise.all([
      caches.keys().then(keys => Promise.all(
        keys.filter(key => key !== CACHE).map(key => caches.delete(key))
      )),
      self.clients.claim()
    ])
  );
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // API responses have their own HTTP caching; keep them out of the shell cache.
  if (url.pathname.includes('/api/')) return;

  const cacheKey = request.mode === 'navigate' ? './index.html' : request;
  event.respondWith(
    fetch(request)
      .then(response => {
        if (response.ok && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE).then(cache => cache.put(cacheKey, copy));
        }
        return response;
      })
      .catch(() => caches.match(cacheKey))
  );
});
