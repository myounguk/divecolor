/* DiveColor · SCUBA HOLIC 수중 색 보정 — Service Worker (v8)
 * v6: the fetch handler is gone on purpose. On iOS Safari an active Service Worker fetch
 * handler can interfere with blob: media loading in WebKit/AVFoundation, which broke
 * <video src="blob:..."> for iPhone .MOV files. This worker only cleans up after itself:
 * it deletes old caches, unregisters itself and stops controlling the page.
 */
const CACHE_NAME = 'divecolor-v8';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
      .then(() => self.registration.unregister())
      .then(() => self.clients.claim())
      .catch(() => {})
  );
});

// No 'fetch' listener: requests (including blob: video URLs) go straight to the network/browser.
