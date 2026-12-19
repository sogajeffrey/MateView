import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { handleRequest } from "./src/index.js";
import { authEnabled, basicAuthOk, WWW_AUTHENTICATE } from "./src/auth.js";

const port = Number(process.env.PORT || 8080);
const dbUrl = process.env.DATABASE_URL ||
  (process.env.PGHOST ? `postgres://${encodeURIComponent(process.env.PGUSER||"teslamate_ro")}:${encodeURIComponent(process.env.PGPASSWORD||"")}@${process.env.PGHOST}:${process.env.PGPORT||5432}/${process.env.PGDATABASE||"teslamate"}` : "");
const env = {
  MOCK_MODE: process.env.MOCK_MODE || (dbUrl ? "0" : "1"),
  ALLOWED_EMAILS: process.env.ALLOWED_EMAILS || "",
  CACHE_TTL_SECONDS: process.env.CACHE_TTL_SECONDS || "0",
  HYPERDRIVE: dbUrl ? { connectionString: dbUrl } : undefined,
  DASHBOARD_USER: process.env.DASHBOARD_USER || "",
  DASHBOARD_PASSWORD: process.env.DASHBOARD_PASSWORD || "",
};
if (!authEnabled(env))
  console.warn("WARNING: Basic Auth disabled (set DASHBOARD_USER + " +
    "DASHBOARD_PASSWORD). Put Cloudflare Access in front of this dashboard.");

// Flip the API marker: this server always exposes /api/* (mock bootstrap
// is labelled source:"mock", so the UI falls back to its built-in mock).
const indexHtml = (await readFile(new URL("./public/index.html", import.meta.url), "utf8"))
  .replace("window.__TM_API__ = false", "window.__TM_API__ = true");

const MANIFEST = { name: "TeslaMate Dashboard", short_name: "TeslaMate",
  description: "Mobile frontend for TeslaMate Postgres", start_url: "/", scope: "/",
  display: "standalone", background_color: "#0b0f16", theme_color: "#0b0f16",
  icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
          { src: "/icon.svg", sizes: "512x512", type: "image/svg+xml", purpose: "maskable" }] };
const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">' +
  '<rect width="512" height="512" rx="110" fill="#0b0f16"/>' +
  '<path d="M286 60 L130 292 h96 L206 452 L392 208 h-104 Z" fill="#e02335"/></svg>';
// Network-first; /api/* is never cached (private location data).
const SW = `const CACHE='teslamate-dashboard-v3';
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

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v) headers.set(k, Array.isArray(v) ? v.join(",") : v);
    const webReq = new Request(url, { method: req.method, headers });

    if (url.pathname.startsWith("/api/")) {
      const response = await handleRequest(webReq, env, {});
      res.writeHead(response.status, Object.fromEntries(response.headers));
      return res.end(Buffer.from(await response.arrayBuffer()));
    }
    if (!basicAuthOk(webReq, env)) {
      res.writeHead(401, { "www-authenticate": WWW_AUTHENTICATE,
        "content-type": "text/plain" });
      return res.end("Authentication required");
    }
    if (url.pathname === "/manifest.webmanifest") {
      res.writeHead(200, { "content-type": "application/manifest+json" });
      return res.end(JSON.stringify(MANIFEST));
    }
    if (url.pathname === "/icon.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml" });
      return res.end(ICON);
    }
    if (url.pathname === "/sw.js") {
      res.writeHead(200, { "content-type": "application/javascript", "cache-control": "no-cache" });
      return res.end(SW);
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
    res.end(indexHtml);
  } catch (e) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: String(e?.message || e) }));
  }
}).listen(port, "0.0.0.0", () => console.log(
  `TeslaMate dashboard on :${port} mock=${env.MOCK_MODE} auth=${authEnabled(env)}`));
