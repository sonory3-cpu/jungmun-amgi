/* 중문암기 service worker: lets the installed app open offline.
   Network first for the page (so updates arrive), cache as fallback. */
const CACHE = "zhlearn-shell-v74";
/* v54: the page (index.html) is one big file; keep ONE copy of it for every in-scope navigation
   (start_url ./?source=pwa, ./, ./index.html ...) under this key. */
const PAGE_KEY = new URL("./index.html", self.location).href;
const SMALL = ["./manifest.webmanifest", "./icon-192.png", "./icon-512.png", "./icon-maskable-192.png", "./icon-maskable-512.png", "./keepalive.wav"];
self.addEventListener("install", (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await c.addAll(SMALL);
    /* the big page is fetched best-effort: a slow/cut connection must not make the install fail */
    try {
      const res = await fetch(PAGE_KEY);
      if (res.ok && !res.redirected) await c.put(PAGE_KEY, res);
    } catch (err) {}
    await self.skipWaiting();
  })());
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
  /* v58: every zhlearn cache that is not one of the three current names is a leftover and is deleted:
     old app shells, old artwork caches (zhlearn-art-v19…v39) and any other recorded-voice cache name.
     The current zhlearn-art-v40 and zhlearn-audio-v1 are never touched here (the saved packs stay).
     v73: the saved audio/index.json is dropped on every shell update so a phone cannot keep playing
     a pre-v64 (or any older-generation) index after the app refreshes. Pack files stay; they are immutable. */
  e.waitUntil((async () => {
    const ks = await caches.keys();
    await Promise.all(ks.filter((k) => /^zhlearn-(shell|art|audio)-/.test(k) && k !== CACHE && k !== ART_CACHE && k !== AUDIO_CACHE).map((k) => caches.delete(k)));
    try {
      const audio = await caches.open(AUDIO_CACHE);
      const keys = await audio.keys();
      await Promise.all(keys.filter((req) => {
        try { return /\/audio\/index\.json$/.test(new URL(req.url).pathname); } catch (err) { return false; }
      }).map((req) => audio.delete(req)));
    } catch (err) {}
    await self.clients.claim();
  })());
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
      /* the index is small: network first, bypassing the HTTP cache, so a version bump is seen.
         Pack files below stay cache-first. The query (?v=74) does not change the pathname match. */
      const fresh = new Request(req.url, { cache: "no-store", method: "GET" });
      e.respondWith(fetchRetry(fresh, 1).then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(AUDIO_CACHE).then((c) => c.put(u.pathname, copy)).catch(() => {}); }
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
    e.respondWith(caches.open(AUDIO_CACHE).then((c) => c.match(req).then((hit) => hit ? rangeOf(req, hit) : fetchRetry(req, 2).then((res) => {
      /* only a whole 200 is stored; a failed store (storage full) never breaks playback */
      if (res.ok && res.status === 200) c.put(req, res.clone()).catch(() => {});
      return res;
    }))));
    return;
  }
  /* YouTube player/video/thumbnail requests are never cached or intercepted (video mode needs the network). */
  if (/(^|\.)(youtube\.com|youtube-nocookie\.com|ytimg\.com|googlevideo\.com|ggpht\.com|youtu\.be)$/.test(u.hostname)) return;
  if (req.method !== "GET" || u.origin !== self.location.origin) return; /* sync server etc. untouched */
  /* page navigations inside the scope (start_url with or without a query/hash, ./ , ./index.html):
     network first, but if the network is slow (or off) show the saved shell so the installed app always opens */
  if (req.mode === "navigate" || req.destination === "document") {
    e.respondWith(navigate(e, req));
    return;
  }
  e.respondWith(
    fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: true }))
      .then((r) => r || new Response("", { status: 504, statusText: "Offline" }))
  );
});
/* v55: a short network hiccup (radio waking up right after the app opens) is retried instead of surfacing as
   a failed clip, which the page would answer with the phone's device voice */
async function fetchRetry(req, tries) {
  let last;
  for (let i = 0; i <= tries; i++) {
    try {
      const res = await fetch(req.clone());
      if (res.status < 500 || i === tries) return res;
      last = res;
    } catch (err) { if (i === tries) throw err; }
    await new Promise((ok) => setTimeout(ok, 400 * Math.pow(2, i)));
  }
  return last;
}
/* a saved clip answers a Range request correctly (206) instead of the whole file with 200 */
async function rangeOf(req, hit) {
  const rg = req.headers.get("range");
  const m = rg && /^bytes=(\d*)-(\d*)$/.exec(rg);
  if (!m || hit.status !== 200) return hit;
  const buf = await hit.arrayBuffer();
  const total = buf.byteLength;
  let start = m[1] === "" ? Math.max(0, total - Number(m[2])) : Number(m[1]);
  let end = m[1] === "" || m[2] === "" ? total - 1 : Math.min(Number(m[2]), total - 1);
  if (start > end || start >= total) return new Response("", { status: 416, headers: { "Content-Range": "bytes */" + total } });
  const h = new Headers(hit.headers);
  h.set("Content-Range", "bytes " + start + "-" + end + "/" + total);
  h.set("Content-Length", String(end - start + 1));
  if (!h.get("Content-Type")) h.set("Content-Type", "application/octet-stream");
  return new Response(buf.slice(start, end + 1), { status: 206, statusText: "Partial Content", headers: h });
}
const NAV_WAIT_MS = 4000;
/* the saved page is only rewritten when the server's copy really changed (the page is ~23 MB) */
function sameVersion(a, b) {
  const ea = a.headers.get("etag"), eb = b.headers.get("etag");
  if (ea && eb) return ea === eb;
  const la = a.headers.get("last-modified"), lb = b.headers.get("last-modified");
  return !!(la && lb && la === lb);
}
async function navigate(e, req) {
  const cache = await caches.open(CACHE);
  const saved = await cache.match(PAGE_KEY);
  const net = fetch(req).then((res) => {
    /* only a plain 200 page is kept (never a redirect copy); update the single saved page */
    if (res.ok && !res.redirected && res.type === "basic" && !(saved && sameVersion(saved, res))) {
      const copy = res.clone();
      e.waitUntil(cache.put(PAGE_KEY, copy).catch(() => {}));
    }
    return res;
  });
  if (!saved) return net.catch(() => new Response("오프라인이에요. 인터넷에 연결한 뒤 한 번 열어 주세요.", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } }));
  /* a saved copy exists: wait for the network a few seconds, then fall back to the saved page */
  const timer = new Promise((ok) => setTimeout(() => ok(null), NAV_WAIT_MS));
  const first = await Promise.race([net.catch(() => null), timer]);
  if (first && (first.ok || first.type === "opaqueredirect")) return first;
  e.waitUntil(net.catch(() => {}));
  return saved;
}
