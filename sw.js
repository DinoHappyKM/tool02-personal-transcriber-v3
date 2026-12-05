const CACHE_PREFIX = 'dino-transcript-shell-';
const CACHE_NAME = CACHE_PREFIX + '0.1.2-rc.2';
const SHELL = [
  './', './index.html', './studio.css', './studio.js', './audio-decoder.js',
  './whisper-worker.js', './transcript-core.js', './cloud-fallback.js',
  './manifest.webmanifest', './dinoh-logo.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache =>
    cache.addAll(SHELL.map(file => new Request(file, { cache: 'reload' })))
  ));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys
    .filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
    .map(key => caches.delete(key)))));
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const scope = new URL(self.registration.scope);
  const url = new URL(event.request.url);
  if (url.origin !== scope.origin) return;
  if (event.request.mode === 'navigate' &&
      [scope.pathname, new URL('./index.html', scope).pathname].includes(url.pathname)) {
    event.respondWith(caches.open(CACHE_NAME).then(cache =>
      cache.match(new URL('./', scope)).then(response => response || fetch(event.request))
    ));
    return;
  }
  if (!SHELL.some(file => new URL(file, scope).href === url.href)) return;
  event.respondWith(caches.open(CACHE_NAME).then(cache =>
    cache.match(event.request).then(response => response || fetch(event.request))
  ));
});
