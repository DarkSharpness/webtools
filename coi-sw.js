// Cross-origin isolation service worker.
//
// GitHub Pages cannot send custom response headers, so pages can never be
// cross-origin isolated on their own (needed for SharedArrayBuffer and
// precise timers). This worker re-serves every same-origin response with the
// two headers that isolation requires. It lives at the site root so its scope
// covers every tool. Pages opt in through shared/coi.js.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', e => {
  const req = e.request;
  // Not answerable by fetch() from a worker; let the browser handle it.
  if (req.cache === 'only-if-cached' && req.mode !== 'same-origin') return;
  e.respondWith(isolate(req));
});

async function isolate(req) {
  const res = await fetch(req);
  // Opaque responses (cross-origin, no CORS) cannot be rewritten.
  if (res.status === 0) return res;
  const headers = new Headers(res.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
