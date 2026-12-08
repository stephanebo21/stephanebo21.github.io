// ArchiScan - service worker de l'application du casque.
// Garde l'application en cache : une fois ouverte avec le cable, elle demarre ensuite
// sans PC. Reseau d'abord (pour recevoir les mises a jour quand le PC est la),
// cache sinon. Les appels /api/ ne sont jamais mis en cache.
"use strict";

const CACHE = "archiscan-casque-v5";
const SHELL = ["./", "casque.js", "casque.css", "manifest.webmanifest", "icon-192.png", "icon-512.png"];
const NETWORK_TIMEOUT_MS = 2500;

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))]);
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET" || !req.url.startsWith(self.registration.scope)) return;
  // toutes les navigations dans l'application ouvrent la meme page
  const key = req.mode === "navigate" ? new URL("./", location.href).href : req;
  e.respondWith(
    withTimeout(fetch(req), NETWORK_TIMEOUT_MS)
      .then((resp) => {
        if (resp.ok) {
          const copy = resp.clone();
          caches.open(CACHE).then((c) => c.put(key, copy));
        }
        return resp;
      })
      .catch(() => caches.match(key, { ignoreSearch: true }).then((hit) => hit || Response.error())),
  );
});
