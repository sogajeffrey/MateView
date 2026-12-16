import test from "node:test";
import assert from "node:assert/strict";
import { handleRequest, authorized } from "../src/index.js";
import { queryFor } from "../src/queries.js";
import { VIEWS } from "../src/mock.js";

const req = p => new Request("https://example.com" + p);
test("health reports mock without hyperdrive", async () => {
  const r = await handleRequest(req("/api/health"), {});
  const d = await r.json(); assert.equal(d.ok, true); assert.equal(d.mock, true);
});
test("overview falls back to labelled mock", async () => {
  const d = await (await handleRequest(req("/api/overview?car=1&days=30"), {})).json();
  assert.equal(d.source, "mock"); assert.ok(d.kpis.distance_km > 0);
});
test("unknown view 404, writes 405", async () => {
  assert.equal((await handleRequest(req("/api/nope"), {})).status, 404);
  assert.equal((await handleRequest(new Request("https://x/api/cars",{method:"POST"}), {})).status, 405);
});
test("bad params are clamped, not interpolated", async () => {
  const d = await (await handleRequest(req("/api/drives?car=1;DROP&days=99999"), {})).json();
  assert.equal(d.days, 3650);
});
test("every view has a live query or alias", () => {
  for (const v of VIEWS) assert.ok(queryFor(v), v);
});
test("no query touches private.tokens or writes", () => {
  for (const v of VIEWS) {
    const t = queryFor(v).text.toLowerCase();
    assert.ok(!t.includes("private") && !/\b(insert|update|delete|drop)\b/.test(t), v);
  }
});
test("ALLOWED_EMAILS gate uses Access header", () => {
  const env = { ALLOWED_EMAILS: "jeff@example.com" };
  assert.equal(authorized(req("/api/cars"), env), false);
  const r = new Request("https://x/api/cars", {headers:{"cf-access-authenticated-user-email":"jeff@example.com"}});
  assert.equal(authorized(r, env), true);
});
test("live failure serves labelled mock with error", async () => {
  const env = { HYPERDRIVE: { connectionString: "postgres://x" } };
  const deps = { liveQuery: async () => { throw new Error("homelab offline"); } };
  const d = await (await handleRequest(req("/api/overview"), env, deps)).json();
  assert.equal(d.source, "mock"); assert.match(d.error, /live query failed/);
});
