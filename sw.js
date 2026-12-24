const CACHE = 'savonia-hb-v6';
const SHELL = [
  '/', '/index.html', '/ai-doctor-hero.webp', '/digital-human.webp',
  '/monitor-heart.webp', '/monitor-movement.webp', '/monitor-oxygen.webp',
  '/monitor-temperature.webp', '/symptom-brain.webp',
  '/dashboard-anatomy.css', '/dashboard-anatomy.js', '/wearable-ble.js', '/config.js', '/accounts.js', '/privacy.html', '/terms.html', '/legal.css', '/legal.js',
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE)
    .then(cache => cache.addAll(SHELL))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys()
    .then(keys => Promise.all(keys
      .filter(key => key.startsWith('savonia-hb-') && key !== CACHE)
      .map(key => caches.delete(key))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin ||
      (!SHELL.includes(url.pathname) && request.mode !== 'navigate') ||
      url.pathname.startsWith('/api/')) return;

  event.respondWith(fetch(request).catch(async () => {
    const cache = await caches.open(CACHE);
    return await cache.match(request) ||
      (request.mode === 'navigate' ? await cache.match('/') : undefined) ||
      Response.error();
  }));
});
