import { mockPayload, VIEWS } from "./mock.js";
import { queryFor } from "./queries.js";
import { liveBootstrap, liveDrivePositions, liveChargeCurve,
  liveChargingCurve, livePositions, mockBootstrap, mockDrivePositions,
  mockChargeCurve, mockChargingCurve, mockPositions } from "./api.js";
import { authEnabled, basicAuthOk, WWW_AUTHENTICATE } from "./auth.js";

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
async function withDb(env, fn) {
  const { default: postgres } = await import("postgres");
  const sql = postgres(env.HYPERDRIVE.connectionString,
    { max: 1, fetch_types: false, prepare: false });
  try {
    // Bootstrap aggregates years of drives/charges/positions; the
    // read-only role's 10s statement_timeout is too tight for it.
    await sql.unsafe("SET statement_timeout = '60s'").catch(() => {});
    return await fn(async (text, params = []) =>
      ({ rows: await sql.unsafe(text, params) }));
  } finally { await sql.end({ timeout: 2 }).catch(() => {}); }
}
let bootstrapCache = null;
let bootstrapInflight = null;
export async function handleRequest(req, env={}, deps={}) {
  const url = new URL(req.url);
  if (!url.pathname.startsWith("/api/")) {
    if (env.ASSETS) return env.ASSETS.fetch(req);
    return new Response("TeslaMate Dashboard — see /api/health", {headers:{"content-type":"text/plain"}});
  }
  const view = url.pathname.slice(5) || "health";
  if (req.method !== "GET") return json({error:"read-only"}, 405);
  // Basic Auth (optional). Health stays public for Docker healthcheck.
  if (view !== "health" && !basicAuthOk(req, env))
    return json({ error: "authentication required" }, 401,
      { "www-authenticate": WWW_AUTHENTICATE });
  if (!authorized(req, env)) return json({error:"unauthorized"}, 401);
  if (view === "health") return json({ ok:true, mock: env.MOCK_MODE==="1" || !env.HYPERDRIVE,
    mode: env.MOCK_MODE==="1" || !env.HYPERDRIVE ? "mock" : "postgres",
    hyperdrive: !!env.HYPERDRIVE, auth: authEnabled(env), views: VIEWS });
  const useMockApi = env.MOCK_MODE === "1" || !env.HYPERDRIVE;
  const detail = url.pathname.match(/^\/api\/(drives|charges)\/(\d+)\/(positions|curve)$/);
  if (view === "bootstrap" || detail || view === "charging-curve" || view === "positions") {
    const carId = intParam(url.searchParams.get("car_id") ?? url.searchParams.get("car"), 1, 1, 100000);
    const daysP = intParam(url.searchParams.get("days"), 14, 1, 365);
    try {
      if (useMockApi) {
        if (view === "bootstrap") return json(mockBootstrap());
        if (view === "charging-curve") return json(mockChargingCurve());
        if (view === "positions") return json(mockPositions(daysP));
        return json(detail[1] === "drives" ? mockDrivePositions() : mockChargeCurve());
      }
      const run = deps.liveApi || (fn => withDb(env, fn));
      let result;
      if (view === "bootstrap") {
        // Bootstrap aggregates all cars/history (~14s on a 2-car DB).
        // Stale-while-revalidate: serve cache up to 10 min instantly,
        // refresh in background after 60s; coalesce concurrent loads.
        const refresh = () => {
          bootstrapInflight ??= run(q => liveBootstrap(q))
            .then(r => { if (r.status === 200)
              bootstrapCache = { at: Date.now(), body: r.body }; return r; })
            .finally(() => { bootstrapInflight = null; });
          return bootstrapInflight;
        };
        if (bootstrapCache) {
          if (Date.now() - bootstrapCache.at >= 60_000)
            refresh().catch(() => {});
          if (Date.now() - bootstrapCache.at < 600_000)
            return json(bootstrapCache.body, 200);
        }
        result = await refresh();
      }
      else if (view === "charging-curve") result = await run(q => liveChargingCurve(q, { carId }));
      else if (view === "positions") result = await run(q => livePositions(q, { carId, days: daysP }));
      else if (detail[1] === "drives") result = await run(q => liveDrivePositions(q, { id: Number(detail[2]) }));
      else result = await run(q => liveChargeCurve(q, { id: Number(detail[2]) }));
      return json(result.body, result.status);
    } catch (e) {
      return json({ error: String(e?.message || e).slice(0, 300) }, 500);
    }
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
