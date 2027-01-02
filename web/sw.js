const SW_VERSION = "v75";

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const isNavigation = req.mode === "navigate" || url.pathname === "/" || url.pathname === "/index.html";
  if (!isNavigation) return;
  event.respondWith(
    fetch(req, { cache: "no-store" }).catch(() => fetch(req))
  );
});
