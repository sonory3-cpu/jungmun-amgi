/* 중문암기 service worker: lets the installed app open offline.
   Network first for the page (so updates arrive), cache as fallback. */
const CACHE = "zhlearn-shell-v51";
const SHELL = ["./", "./index.html", "./manifest.webmanifest", "./icon-192.png", "./icon-512.png", "./keepalive.wav"];
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
const ART_CACHE = "zhlearn-art-v40";
/* recorded voice clips (audio/): cache-first, kept across app updates; a new pack ships with new file names */
const AUDIO_CACHE = "zhlearn-audio-v1";
const ART_MEM = new Map();
self.addEventListener("message", (e) => {
  const d = e.data;
  if (!d || d.type !== "zhlearn-art") return;
  if (d.op === "clear") ART_MEM.clear();
  else if (d.op === "put" && d.url && d.buf) ART_MEM.set(d.url, { buf: d.buf, type: d.mime || "image/png" });
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE && k !== ART_CACHE && k !== AUDIO_CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const req = e.request;
  const u = new URL(req.url);
  if (u.origin === self.location.origin && /\/art\/[^/]+\.png$/.test(u.pathname)) {
    e.respondWith((async () => {
      const mem = ART_MEM.get(req.url);
      if (mem) return new Response(mem.buf, { headers: { "Content-Type": mem.type, "Cache-Control": "no-cache" } });
      const c = await caches.open(ART_CACHE);
      const hit = await c.match(req);
      if (hit) return hit;
      return new Response("", { status: 404, statusText: "No artwork" });
    })());
    return;
  }
  if (u.origin === self.location.origin && /\/audio\/[^/]+$/.test(u.pathname) && req.method === "GET") {
    if (/\/audio\/index\.json$/.test(u.pathname)) {
      /* the index is small: network first so a new pack is seen, cache for offline */
      e.respondWith(fetch(req).then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(AUDIO_CACHE).then((c) => c.put(u.pathname, copy)); }
        return res;
      }).catch(() => caches.open(AUDIO_CACHE).then((c) => c.match(u.pathname)).then((r) => {
        if (!r) return new Response("", { status: 504 });
        /* v46: offline copy — mark it so the page does not delete old packs based on a possibly old index */
        return r.arrayBuffer().then((b) => {
          const h = new Headers(r.headers); h.set("X-Audio-Index", "cache");
          return new Response(b, { status: r.status, statusText: r.statusText, headers: h });
        });
      })));
      return;
    }
    e.respondWith(caches.open(AUDIO_CACHE).then((c) => c.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok) c.put(req, res.clone());
      return res;
    }))));
    return;
  }
  /* YouTube player/video/thumbnail requests are never cached or intercepted (video mode needs the network). */
  if (/(^|\.)(youtube\.com|youtube-nocookie\.com|ytimg\.com|googlevideo\.com|ggpht\.com|youtu\.be)$/.test(u.hostname)) return;
  if (req.method !== "GET" || u.origin !== self.location.origin) return; /* sync server etc. untouched */
  e.respondWith(
    fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req).then((r) => r || caches.match("./index.html")))
  );
});
