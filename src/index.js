import { mockPayload, VIEWS } from "./mock.js";
import { queryFor } from "./queries.js";

const json = (obj, status=200, extra={}) => new Response(JSON.stringify(obj), {
  status, headers: { "content-type":"application/json", "cache-control":"private, max-age=0", ...extra }});
const intParam = (v, def, min, max) => {
  const n = Number.parseInt(v ?? "", 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};
export function authorized(req, env) {
  // Cloudflare Access injects this header after authenticating the user.
  // If ALLOWED_EMAILS is set, enforce it; otherwise rely on Access policy
  // (README: do not deploy publicly without Access).
  const allow = (env.ALLOWED_EMAILS||"").split(",").map(s=>s.trim().toLowerCase()).filter(Boolean);
  if (!allow.length) return true;
  const email = (req.headers.get("cf-access-authenticated-user-email")||"").toLowerCase();
  return allow.includes(email);
}
async function liveQuery(env, view, car, days) {
  const q = queryFor(view);
  if (!q) return null;
  const { default: postgres } = await import("postgres");
  const sql = postgres(env.HYPERDRIVE.connectionString, { max: 1, fetch_types: false, prepare: false });
  try {
    const values = q.params.map(p => p === "car" ? car : days);
    const rows = await sql.unsafe(q.text, values);
    return { source:"live", view, car_id:car, days, generated_at:new Date().toISOString(), rows };
  } finally { await sql.end({ timeout: 2 }).catch(()=>{}); }
}
export async function handleRequest(req, env={}, deps={}) {
  const url = new URL(req.url);
  if (!url.pathname.startsWith("/api/")) {
    if (env.ASSETS) return env.ASSETS.fetch(req);
    return new Response("TeslaMate Dashboard — see /api/health", {headers:{"content-type":"text/plain"}});
  }
  if (req.method !== "GET") return json({error:"read-only"}, 405);
  if (!authorized(req, env)) return json({error:"unauthorized"}, 401);
  const view = url.pathname.slice(5) || "health";
  if (view === "health") return json({ ok:true, mock: env.MOCK_MODE==="1" || !env.HYPERDRIVE,
    hyperdrive: !!env.HYPERDRIVE, views: VIEWS });
  if (view === "bootstrap") {
    // Compatibility shim for the existing space frontend, which expects one
    // bootstrap payload. Full-fidelity bootstrap (settings/aux/detail) is
    // documented in README as the drop-in step when index.html is exported.
    const carB = intParam(url.searchParams.get("car"), 1, 1, 1000);
    const daysB = intParam(url.searchParams.get("days"), 90, 1, 3650);
    if (env.MOCK_MODE === "1" || !env.HYPERDRIVE)
      return json({ ...mockPayload("overview", carB, daysB), cars: mockPayload("cars").cars,
        drives: mockPayload("drives", carB, daysB).rows, charges: mockPayload("charges", carB, daysB).rows });
    return json({ mock: true, error: "bootstrap not yet wired live; use per-view endpoints" }, 503);
  }
  if (view !== "cars" && !VIEWS.includes(view)) return json({error:"unknown view", views:VIEWS}, 404);
  const car = intParam(url.searchParams.get("car"), 1, 1, 1000);
  const days = intParam(url.searchParams.get("days"), 30, 1, 3650);

  // Edge cache (per-URL). Private data: only cache behind Access; TTL short.
  const ttl = intParam(env.CACHE_TTL_SECONDS, 60, 0, 3600);
  const cache = deps.cache ?? (typeof caches !== "undefined" ? caches.default : null);
  const cacheKey = new Request(url.toString(), { method:"GET" });
  if (cache && ttl > 0) { const hit = await cache.match(cacheKey); if (hit) return hit; }

  let payload;
  const useMock = env.MOCK_MODE === "1" || !env.HYPERDRIVE;
  try {
    payload = useMock ? mockPayload(view, car, days)
      : await (deps.liveQuery || liveQuery)(env, view, car, days);
    if (!payload) payload = mockPayload(view, car, days);
  } catch (e) {
    // Homelab offline etc.: serve labelled mock rather than a blank dashboard,
    // but surface the error so it is not mistaken for live data.
    payload = { ...mockPayload(view, car, days), error: "live query failed; showing mock", detail: String(e?.message||e).slice(0,200) };
  }
  const res = json(payload, 200, ttl>0 ? {"cache-control":`private, max-age=${ttl}`} : {});
  if (cache && ttl > 0 && payload.source === "live") {
    const put = cache.put(cacheKey, res.clone());
    if (deps.ctx?.waitUntil) deps.ctx.waitUntil(put); else await put.catch(()=>{});
  }
  return res;
}
export default { fetch: (req, env, ctx) => handleRequest(req, env, { ctx }) };
