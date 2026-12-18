/*
 * Service worker: offline app shell + Web Share Target.
 * A GPX shared from another app (e.g. OsmAnd) is POSTed to ./share; it is
 * stashed in a cache and the page is opened with ?shared to pick it up.
 */
const SHELL = 'gpx-stats-v1';
const ASSETS = ['./', './index.html', './analyze.js', './map.js', './manifest.webmanifest', './icon-192.png', './icon-512.png'];
const CDN = ['https://cdnjs.cloudflare.com/', 'https://fonts.googleapis.com/', 'https://fonts.gstatic.com/'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('gpx-stats-') && k !== SHELL).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request, url = new URL(req.url);

  if (req.method === 'POST' && url.origin === location.origin && url.pathname.endsWith('/share')) {
    e.respondWith((async () => {
      const form = await req.formData();
      const file = form.get('gpx');
      if (file && typeof file !== 'string') {
        const cache = await caches.open('gpx-share');
        await cache.put('shared.gpx', new Response(file, { headers: { 'X-File-Name': encodeURIComponent(file.name || 'compartido.gpx') } }));
      }
      return Response.redirect(new URL('./?shared=1', self.registration.scope).href, 303);
    })());
    return;
  }
  if (req.method !== 'GET') return;

  // Own files: network first so updates show up, cache when offline.
  if (url.origin === location.origin) {
    e.respondWith(fetch(req)
      .then((resp) => { const copy = resp.clone(); caches.open(SHELL).then((c) => c.put(req, copy)); return resp; })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match('./index.html'))));
    return;
  }
  // Library and fonts: cache first. Map tiles are not cached (OSM tile policy).
  if (CDN.some((p) => req.url.startsWith(p))) {
    e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((resp) => {
      const copy = resp.clone(); caches.open(SHELL).then((c) => c.put(req, copy)); return resp;
    })));
  }
});
