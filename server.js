import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { handleRequest } from "./src/index.js";
import { authEnabled, basicAuthOk, WWW_AUTHENTICATE } from "./src/auth.js";

const port = Number(process.env.PORT || 8080);
const dbUrl = process.env.DATABASE_URL ||
  (process.env.PGHOST ? `postgres://${encodeURIComponent(process.env.PGUSER||"mateview_ro")}:${encodeURIComponent(process.env.PGPASSWORD||"")}@${process.env.PGHOST}:${process.env.PGPORT||5432}/${process.env.PGDATABASE||"postgres"}` : "");
const env = {
  MOCK_MODE: process.env.MOCK_MODE || (dbUrl ? "0" : "1"),
  CACHE_TTL_SECONDS: process.env.CACHE_TTL_SECONDS || "0",
  DATABASE_URL: dbUrl || undefined,
  DASHBOARD_USER: process.env.DASHBOARD_USER || "",
  DASHBOARD_PASSWORD: process.env.DASHBOARD_PASSWORD || "",
};
if (!authEnabled(env))
  console.warn("WARNING: Basic Auth disabled (set DASHBOARD_USER + " +
    "DASHBOARD_PASSWORD). Put it behind your reverse proxy / VPN before exposing it.");

// Flip the API marker: this server always exposes /api/* (mock bootstrap
// is labelled source:"mock", so the UI falls back to its built-in mock).
const indexHtml = (await readFile(new URL("./public/index.html", import.meta.url), "utf8"))
  .replace("window.__MATEVIEW_API__ = false", "window.__MATEVIEW_API__ = true");

const MANIFEST = { name: "MateView", short_name: "MateView",
  description: "Mobile EV data dashboard for a compatible Postgres schema", start_url: "/", scope: "/",
  display: "standalone", background_color: "#0b0f16", theme_color: "#0b0f16",
  icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
          { src: "/icon.svg", sizes: "512x512", type: "image/svg+xml", purpose: "maskable" }] };
const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">' +
  '<rect width="512" height="512" rx="110" fill="#0b0f16"/>' +
  '<path d="M286 60 L130 292 h96 L206 452 L392 208 h-104 Z" fill="#e02335"/></svg>';
// Network-first; /api/* is never cached (private location data).
const SW = `const CACHE='mateview-v3';
self.addEventListener('install',e=>{self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(c=>c.addAll(['/','/manifest.webmanifest','/icon.svg'])))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys()
  .then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k))))
  .then(()=>self.clients.claim()))});
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);
  if(u.pathname.startsWith('/api/'))return;
  e.respondWith(fetch(e.request).then(r=>{if(e.request.method==='GET'&&r.ok){
    const copy=r.clone();caches.open(CACHE).then(c=>c.put(e.request,copy));}return r;})
    .catch(()=>caches.match(e.request)))});`;

// gzip for JSON/text responses >=1KB when the client accepts it.
// Bootstrap is ~1.6MB of JSON and repeats byte-identical while the
// SWR cache in src/index.js holds, so keep its gzipped buffer and
// reuse it instead of re-compressing every request.
const COMPRESSIBLE = /^(application\/json|application\/manifest\+json|text\/|application\/javascript|image\/svg\+xml)/;
const acceptsGzip = req => /(?:^|,)\s*gzip\s*(?:;q=(?!0(?:\.0+)?(?:\s|,|$))[^,]*)?(?:\s|,|$)/i
  .test(req.headers["accept-encoding"] || "");
let bootstrapGz = null; // { raw: Buffer, gz: Buffer }
const indexHtmlBuf = Buffer.from(indexHtml);
const indexHtmlGz = gzipSync(indexHtmlBuf);
function send(req, res, status, headers, body, preGz = null) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const type = headers["content-type"] || "";
  if (buf.length >= 1024 && COMPRESSIBLE.test(type) && acceptsGzip(req)) {
    let gz = preGz;
    if (!gz && /^\/api\/bootstrap(?:\?|$)/.test(req.url || "")) {
      if (bootstrapGz?.raw.equals(buf)) gz = bootstrapGz.gz;
      else { gz = gzipSync(buf); bootstrapGz = { raw: buf, gz }; }
    }
    gz ??= gzipSync(buf);
    res.writeHead(status, { ...headers, "content-encoding": "gzip",
      "content-length": gz.length, vary: "Accept-Encoding" });
    return res.end(gz);
  }
  res.writeHead(status, { ...headers, "content-length": buf.length,
    ...(COMPRESSIBLE.test(type) ? { vary: "Accept-Encoding" } : {}) });
  return res.end(buf);
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v) headers.set(k, Array.isArray(v) ? v.join(",") : v);
    const webReq = new Request(url, { method: req.method, headers });

    if (url.pathname.startsWith("/api/")) {
      const response = await handleRequest(webReq, env, {});
      const headers = Object.fromEntries(response.headers);
      delete headers["content-length"];
      delete headers["content-encoding"];
      return send(req, res, response.status, headers,
        Buffer.from(await response.arrayBuffer()));
    }
    if (!basicAuthOk(webReq, env)) {
      res.writeHead(401, { "www-authenticate": WWW_AUTHENTICATE,
        "content-type": "text/plain" });
      return res.end("Authentication required");
    }
    if (url.pathname === "/manifest.webmanifest")
      return send(req, res, 200, { "content-type": "application/manifest+json" },
        JSON.stringify(MANIFEST));
    if (url.pathname === "/icon.svg")
      return send(req, res, 200, { "content-type": "image/svg+xml" }, ICON);
    if (url.pathname === "/sw.js")
      return send(req, res, 200, { "content-type": "application/javascript",
        "cache-control": "no-cache" }, SW);
    return send(req, res, 200, { "content-type": "text/html; charset=utf-8",
      "cache-control": "no-cache" }, indexHtmlBuf, indexHtmlGz);
  } catch (e) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: String(e?.message || e) }));
  }
}).listen(port, "0.0.0.0", () => console.log(
  `MateView dashboard on :${port} mock=${env.MOCK_MODE} auth=${authEnabled(env)}`));
