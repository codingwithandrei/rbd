// Service worker for the installable app (PWA).
// This is a live data app, so it caches almost nothing:
//  - Pages, scripts, styles and images always come from the network, exactly as without a service worker,
//    so every reload gets the latest deploy and the ?v= cache-busting keeps working.
//  - Cross-origin requests (Firebase/Firestore, Google Sheets, Apps Script, EmailJS, CDNs) are never touched.
//  - The only cached file is a small offline page, shown when a page can't load because there's no connection.
// Bump VERSION when offline.html or the icons change.
var VERSION = 'rbd-v1';
var OFFLINE_URL = 'offline.html';

self.addEventListener('install', function (event) {
    event.waitUntil(
        caches.open(VERSION).then(function (cache) {
            return fetch(OFFLINE_URL, { cache: 'no-store' }).then(function (res) {
                if (!res.ok) throw new Error('offline page ' + res.status);
                // Re-wrap so a clean-URL redirect (offline.html -> /offline on Vercel) can't leave a
                // "redirected" response that navigations refuse to use.
                return res.blob().then(function (body) {
                    return cache.put(OFFLINE_URL, new Response(body, {
                        headers: { 'Content-Type': 'text/html; charset=utf-8' }
                    }));
                });
            });
        }).then(function () { return self.skipWaiting(); })
    );
});

self.addEventListener('activate', function (event) {
    event.waitUntil(
        caches.keys().then(function (keys) {
            return Promise.all(keys.filter(function (k) { return k !== VERSION; }).map(function (k) { return caches.delete(k); }));
        }).then(function () { return self.clients.claim(); })
    );
});

self.addEventListener('fetch', function (event) {
    var req = event.request;
    // Only page loads on this site. Everything else (scripts, data, uploads, other sites) goes straight
    // to the network without the service worker in the way.
    if (req.mode !== 'navigate' || req.method !== 'GET') return;
    if (new URL(req.url).origin !== self.location.origin) return;

    event.respondWith(
        fetch(req).catch(function () {
            return caches.open(VERSION).then(function (cache) {
                return cache.match(OFFLINE_URL);
            }).then(function (res) {
                return res || new Response('No connection - reconnect and try again.', {
                    status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' }
                });
            });
        })
    );
});
