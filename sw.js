const base = new URL(self.registration.scope);
const prefix = "moneytracker:" + base.pathname + ":";
const version = prefix + "1";
const assets = [
  "./", "./index.html", "./styles.css", "./app.js", "./ledger.js", "./vault.js",
  "./manifest.webmanifest", "./icons/icon-180.png", "./icons/icon-192.png", "./icons/icon-512.png"
].map(path => new URL(path, base).href);

self.addEventListener("install", event => {
  event.waitUntil(caches.open(version).then(cache =>
    cache.addAll(assets.map(url => new Request(url, { cache: "reload" })))
  ));
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => name.startsWith(prefix) && name !== version).map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) return;
  const isAppPage = request.mode === "navigate" &&
    (url.pathname === base.pathname || url.pathname === base.pathname + "index.html");
  const cacheKey = isAppPage ? assets[0] : url.origin + url.pathname;
  if (!assets.includes(cacheKey)) return;
  event.respondWith((async () => {
    const cache = await caches.open(version);
    return (await cache.match(cacheKey)) ?? fetch(request);
  })());
});
