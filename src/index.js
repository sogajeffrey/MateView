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
async function liveQuery(env, view, car, days) {
  const q = queryFor(view);
  if (!q) return null;
  const { default: postgres } = await import("postgres");
  const sql = postgres(env.DATABASE_URL, { max: 1, fetch_types: false, prepare: false });
  try {
    const values = q.params.map(p => p === "car" ? car : days);
    const rows = await sql.unsafe(q.text, values);
    return { source:"live", view, car_id:car, days, generated_at:new Date().toISOString(), rows };
  } finally { await sql.end({ timeout: 2 }).catch(()=>{}); }
}
async function withDb(env, fn) {
  const { default: postgres } = await import("postgres");
  const sql = postgres(env.DATABASE_URL,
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
// Detail endpoints (drive positions, charge curves, positions): the
// underlying rows are immutable once a drive/charge ends, and repeat
// views are common. In-memory TTL cache, LRU-capped.
const DETAIL_TTL_MS = 300_000;
const DETAIL_CACHE_MAX = 50; // each entry can hold ~1000 points
const detailCache = new Map(); // key -> { at, body }
function detailCacheGet(key) {
  const hit = detailCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at >= DETAIL_TTL_MS) { detailCache.delete(key); return null; }
  detailCache.delete(key); detailCache.set(key, hit); // LRU touch
  return hit.body;
}
function detailCacheSet(key, body) {
  detailCache.delete(key);
  detailCache.set(key, { at: Date.now(), body });
  while (detailCache.size > DETAIL_CACHE_MAX)
    detailCache.delete(detailCache.keys().next().value);
}
export async function handleRequest(req, env={}, deps={}) {
  const url = new URL(req.url);
  if (!url.pathname.startsWith("/api/")) {
    return new Response("MateView — see /api/health", {headers:{"content-type":"text/plain"}});
  }
  const view = url.pathname.slice(5) || "health";
  if (req.method !== "GET") return json({error:"read-only"}, 405);
  // Basic Auth (optional). Health stays public for Docker healthcheck.
  if (view !== "health" && !basicAuthOk(req, env))
    return json({ error: "authentication required" }, 401,
      { "www-authenticate": WWW_AUTHENTICATE });
  if (view === "health") return json({ ok:true, mock: env.MOCK_MODE==="1" || !env.DATABASE_URL,
    mode: env.MOCK_MODE==="1" || !env.DATABASE_URL ? "mock" : "postgres",
    auth: authEnabled(env), views: VIEWS });
  const useMockApi = env.MOCK_MODE === "1" || !env.DATABASE_URL;
  const detail = url.pathname.match(/^\/api\/(drives|charges)\/(\d+)\/(positions|curve)$/);
  if (view === "bootstrap" || detail || view === "charging-curve" || view === "positions") {
    const carId = intParam(url.searchParams.get("car_id") ?? url.searchParams.get("car"), 1, 1, 100000);
    const daysP = intParam(url.searchParams.get("days"), 14, 1, 365);
    // Auth already enforced above; cache lookup only after it.
    const detailKey = view === "bootstrap" ? null
      : `${useMockApi ? "mock" : "live"}:${url.pathname}${url.search}`;
    if (detailKey) {
      const cached = detailCacheGet(detailKey);
      if (cached) return json(cached, 200);
    }
    try {
      if (useMockApi) {
        const body = view === "bootstrap" ? mockBootstrap()
          : view === "charging-curve" ? mockChargingCurve()
          : view === "positions" ? mockPositions(daysP)
          : detail[1] === "drives" ? mockDrivePositions() : mockChargeCurve();
        if (detailKey) detailCacheSet(detailKey, body);
        return json(body);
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
      if (detailKey && result.status === 200) detailCacheSet(detailKey, result.body);
      return json(result.body, result.status);
    } catch (e) {
      return json({ error: String(e?.message || e).slice(0, 300) }, 500);
    }
  }
  if (view !== "cars" && !VIEWS.includes(view)) return json({error:"unknown view", views:VIEWS}, 404);
  const car = intParam(url.searchParams.get("car"), 1, 1, 1000);
  const days = intParam(url.searchParams.get("days"), 30, 1, 3650);

  const ttl = intParam(env.CACHE_TTL_SECONDS, 60, 0, 3600);
  let payload;
  const useMock = env.MOCK_MODE === "1" || !env.DATABASE_URL;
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
  return res;
}
export default { fetch: (req, env, ctx) => handleRequest(req, env, { ctx }) };
