import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { handleRequest } from "./src/index.js";

const port = Number(process.env.PORT || 8080);
const dbUrl = process.env.DATABASE_URL ||
  (process.env.PGHOST ? `postgres://${encodeURIComponent(process.env.PGUSER||"teslamate_ro")}:${encodeURIComponent(process.env.PGPASSWORD||"")}@${process.env.PGHOST}:${process.env.PGPORT||5432}/${process.env.PGDATABASE||"teslamate"}` : "");
const env = {
  MOCK_MODE: process.env.MOCK_MODE || (dbUrl ? "0" : "1"),
  ALLOWED_EMAILS: process.env.ALLOWED_EMAILS || "",
  CACHE_TTL_SECONDS: process.env.CACHE_TTL_SECONDS || "0",
  HYPERDRIVE: dbUrl ? { connectionString: dbUrl } : undefined,
};
const indexHtml = await readFile(new URL("./public/index.html", import.meta.url));

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (!url.pathname.startsWith("/api/")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
      return res.end(indexHtml);
    }
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v) headers.set(k, Array.isArray(v) ? v.join(",") : v);
    const response = await handleRequest(new Request(url, { method: req.method, headers }), env, {});
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (e) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: String(e?.message || e) }));
  }
}).listen(port, "0.0.0.0", () => console.log(`TeslaMate dashboard on :${port} mock=${env.MOCK_MODE}`));
