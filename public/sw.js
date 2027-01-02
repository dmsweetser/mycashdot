'use strict';

/* MyCashDot service worker: the app shell lives in a versioned cache
   so the installed app opens fast and survives a flaky connection.
   Money data is NEVER cached — every /api request goes straight to
   the network, so a stale balance can never be served from here.
   Bump SHELL_VERSION whenever the shell changes and old caches are
   cleaned up on activate. */

const SHELL_VERSION = 'v67';
const SHELL_CACHE = `mycashdot-shell-${SHELL_VERSION}`;
const SHELL_FILES = [
  '/app',
  '/css/style.css',
  '/js/app.js',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_FILES))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            // Everything but the current shell goes — including
            // the old voice-entry model caches ('mycashdot-models-v1',
            // 'transformers-cache') left on devices from before
            // round 68 removed the feature.
            .filter((k) => k !== SHELL_CACHE)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // Plaid CDN etc. — not ours to cache

  // API calls: network only. Never served from, never written to cache.
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/webhooks/')) return;

  // Page loads: freshest HTML wins; the cached shell is the offline
  // fallback so the installed app still opens on a dead connection.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).catch(async () => {
        const cache = await caches.open(SHELL_CACHE);
        return (await cache.match('/app')) || Response.error();
      })
    );
    return;
  }

  // Shell files and other same-origin static GETs: serve the cache
  // right away and refresh it in the background.
  event.respondWith(
    caches.open(SHELL_CACHE).then(async (cache) => {
      const cached = await cache.match(request);
      const network = fetch(request)
        .then((response) => {
          if (response && response.ok) cache.put(request, response.clone());
          return response;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});

/* Phone alerts (round 23): the server pushes a small JSON note —
   { title, body } — when a pay-it-myself bill is coming up. Show it
   as-is; tapping it opens (or focuses) the app. */
self.addEventListener('push', (event) => {
  let data = { title: 'MyCashDot', body: 'A bill you pay yourself is coming up.' };
  try {
    if (event.data) data = { ...data, ...event.data.json() };
  } catch { /* a garbled push still shows the plain fallback */ }
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      tag: 'mycashdot-pay-alert',
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if (new URL(client.url).origin === self.location.origin) {
        await client.focus();
        return;
      }
    }
    await self.clients.openWindow('/app');
  })());
});
