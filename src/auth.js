// Optional HTTP Basic Auth. Enabled when DASHBOARD_USER and
// DASHBOARD_PASSWORD are both set. /api/health stays public so the
// Docker healthcheck works without credentials.
const enc = new TextEncoder();
export function timingSafeEqual(a, b) {
  const x = enc.encode(String(a)), y = enc.encode(String(b));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++)
    diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}
export const authEnabled = env =>
  Boolean(env.DASHBOARD_USER && env.DASHBOARD_PASSWORD);
export function basicAuthOk(req, env) {
  if (!authEnabled(env)) return true;
  const header = req.headers.get("authorization") || "";
  if (!header.startsWith("Basic ")) return false;
  let decoded;
  try { decoded = Buffer.from(header.slice(6), "base64").toString(); }
  catch { return false; }
  const i = decoded.indexOf(":");
  if (i < 0) return false;
  const userOk = timingSafeEqual(decoded.slice(0, i), env.DASHBOARD_USER);
  const passOk = timingSafeEqual(decoded.slice(i + 1), env.DASHBOARD_PASSWORD);
  return userOk && passOk;
}
export const WWW_AUTHENTICATE = 'Basic realm="TeslaMate Dashboard", charset="UTF-8"';
