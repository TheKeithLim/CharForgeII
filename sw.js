// Herobinder offline cache.
//
// Every app file is saved as one set. Pages and files are always served from
// that saved set, so the app opens with no signal and never mixes old and new
// files. Each time the app is opened, the worker fetches the whole set again in
// the background. If anything changed and every file arrived, it swaps in the
// new set and tells open tabs, which offer a Reload.
// Every app under this site's address shares one set of caches, and the copy at the
// app's old address used "cfp-v1". So this name, and the prefix cleaned up below,
// must be this app's own.
const CACHE = "herobinder-v1";
const FLAG = "./__cf-update-ready";
const FILES = [
  "./",
  "./index.html",
  "./app.js",
  "./cloud-config.js",
  "./app.css",
  "./boot.js",
  "./srd.json",
  "./manifest.webmanifest",
  "./icon-192.png",
  "./icon-512.png",
  "./fonts/alegreya-500.woff2",
  "./fonts/source-sans-3-400.woff2",
  "./fonts/source-sans-3-400-italic.woff2",
  "./fonts/source-sans-3-500.woff2",
  "./fonts/source-sans-3-600.woff2",
  "./fonts/source-sans-3-700.woff2",
  "./fonts/barlow-semi-condensed-500.woff2",
  "./fonts/barlow-semi-condensed-600.woff2",
  "./fonts/barlow-semi-condensed-700.woff2",
  "./fonts/spectral-400.woff2",
  "./fonts/spectral-400-italic.woff2",
  "./fonts/spectral-600.woff2",
  "./fonts/spectral-700.woff2",
];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: "reload" }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("herobinder-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// A page asks once it has loaded, in case the check finished before it existed.
self.addEventListener("message", (e) => {
  if (!e.data || e.data.type !== "cf-check") return;
  e.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.match(FLAG))
      .then((hit) => {
        if (hit && e.source) e.source.postMessage({ type: "cf-update" });
      }),
  );
});

async function tellClients() {
  const list = await self.clients.matchAll({ type: "window" });
  for (const c of list) c.postMessage({ type: "cf-update" });
}

const same = (a, b) => {
  if (a.byteLength !== b.byteLength) return false;
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
};

let checking = null;
// Fetch the whole set; swap it in only if something changed and all of it arrived.
function checkForUpdate() {
  if (checking) return checking;
  checking = (async () => {
    const cache = await caches.open(CACHE);
    const fresh = await Promise.all(
      FILES.map(async (f) => {
        const res = await fetch(f, { cache: "no-cache" });
        if (!res.ok) throw new Error(f + " " + res.status);
        return [f, res, await res.clone().arrayBuffer()];
      }),
    );
    let changed = false;
    for (const [f, , buf] of fresh) {
      const old = await cache.match(f);
      if (!old || !same(await old.arrayBuffer(), buf)) changed = true;
    }
    if (!changed) return;
    await Promise.all(fresh.map(([f, res]) => cache.put(f, res)));
    await cache.put(FLAG, new Response("1"));
    await tellClients();
  })()
    .catch(() => {})
    .finally(() => {
      checking = null;
    });
  return checking;
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET" || new URL(req.url).origin !== self.location.origin) return;
  const nav = req.mode === "navigate";
  e.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      if (nav) {
        // This load gets the newest saved set, so any waiting update is now in use.
        await cache.delete(FLAG);
        e.waitUntil(checkForUpdate());
      }
      const hit = await cache.match(nav ? "./" : req, { ignoreSearch: true });
      if (hit) return hit;
      try {
        return await fetch(req);
      } catch {
        return Response.error();
      }
    })(),
  );
});
