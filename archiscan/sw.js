// ArchiScan - service worker de l'application du casque.
// Garde l'application en cache : une fois ouverte avec le cable, elle demarre ensuite
// sans PC. Reseau d'abord (pour recevoir les mises a jour quand le PC est la),
// cache sinon. Les appels /api/ ne sont jamais mis en cache.
"use strict";

const CACHE = "archiscan-casque-v12";
const SHELL = ["./", "casque.js", "casque.css", "manifest.webmanifest", "icon-192.png", "icon-512.png"];
const NETWORK_TIMEOUT_MS = 2500;

self.addEventListener("install", (e) => {
  const fresh = SHELL.map((u) => new Request(u, { cache: "no-cache" }));
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(fresh)).then(() => self.skipWaiting()));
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
    // no-cache : GitHub Pages fait garder les fichiers 10 min par le navigateur ; on revalide
    // a chaque fois pour recevoir tout de suite une mise a jour
    withTimeout(fetch(req.url, { cache: "no-cache", credentials: "same-origin" }), NETWORK_TIMEOUT_MS)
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
