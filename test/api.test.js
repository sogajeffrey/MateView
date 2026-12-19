import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { handleRequest } from "../src/index.js";

const req = (p, headers) => new Request("https://example.com" + p, { headers });
const basic = (u, p) => ({ authorization: "Basic " + Buffer.from(`${u}:${p}`).toString("base64") });
const AUTH = { DASHBOARD_USER: "jeff", DASHBOARD_PASSWORD: "s3cret:with:colons" };

test("mock bootstrap matches Space contract shape", async () => {
  const d = await (await handleRequest(req("/api/bootstrap"), {})).json();
  assert.equal(d.source, "mock");
  for (const k of ["settings", "cars", "drives", "charges", "states",
    "updates", "geofences", "addresses", "positionsDaily"])
    assert.ok(k in d, k);
  assert.ok(d.cars[0].latest.batteryLevel != null);
  assert.ok(d.cars[0].aux.degradationPct != null);
  assert.ok(d.cars[0].consumption90.distanceKm > 0);
  assert.ok(d.drives[0].startPlace && d.charges[0].chargerPhases != null);
});
test("mock detail endpoints shapes", async () => {
  const dp = await (await handleRequest(req("/api/drives/5/positions"), {})).json();
  assert.ok(dp.points[0].speedKmh != null && dp.points[0].tpmsBar.length === 4);
  const cc = await (await handleRequest(req("/api/charges/5/curve"), {})).json();
  assert.ok(cc.points[0].chargerPowerKw != null);
  const dc = await (await handleRequest(req("/api/charging-curve?car_id=1"), {})).json();
  assert.ok(dc.curve[0].soc != null && dc.curve[0].avgKw > 0);
  const pos = await (await handleRequest(req("/api/positions?car_id=1&days=99999"), {})).json();
  assert.ok(pos.points.length <= 120); // days clamped to 365, mock capped
  assert.ok(pos.points[0].batteryLevel != null);
});
test("detail 404/405 and bad id", async () => {
  assert.equal((await handleRequest(req("/api/drives/abc/positions"), {})).status, 404);
  assert.equal((await handleRequest(new Request("https://x/api/bootstrap", { method: "POST" }), {})).status, 405);
});
test("live bootstrap via injected query returns postgres source", async () => {
  const env = { HYPERDRIVE: { connectionString: "postgres://x" } };
  const deps = { liveApi: fn => fn(async text => {
    if (/FROM cars c/.test(text)) return { rows: [{ id: 1, name: "Model S", model: "S", efficiency: "0.16", display_priority: 1 }] };
    if (/unit_of_length, unit_of_temperature/.test(text)) return { rows: [{ unit_of_length: "mi" }] };
    return { rows: [] };
  }) };
  const d = await (await handleRequest(req("/api/bootstrap"), env, deps)).json();
  assert.equal(d.source, "postgres");
  assert.equal(d.cars[0].name, "Model S");
  assert.equal(d.settings.unitOfLength, "mi");
});
test("api.js SQL: no private.tokens, no writes, no cars.version", () => {
  const src = readFileSync(new URL("../src/api.js", import.meta.url), "utf8").toLowerCase();
  assert.ok(!src.includes("private.tokens") || src.includes("never private.tokens"));
  assert.ok(!/from private|join private/.test(src));
  assert.ok(!/\b(insert into|update \w+ set|delete from|drop table)\b/.test(src));
  assert.ok(!/c\.version/.test(src));
});
test("basic auth off by default, health public when on", async () => {
  assert.equal((await handleRequest(req("/api/bootstrap"), {})).status, 200);
  assert.equal((await handleRequest(req("/api/health"), AUTH)).status, 200);
});
test("basic auth protects api, wrong password 401 + challenge", async () => {
  const noCred = await handleRequest(req("/api/bootstrap"), AUTH);
  assert.equal(noCred.status, 401);
  assert.match(noCred.headers.get("www-authenticate"), /Basic realm="TeslaMate Dashboard"/);
  assert.equal((await handleRequest(req("/api/bootstrap", basic("jeff", "wrong")), AUTH)).status, 401);
  assert.equal((await handleRequest(req("/api/bootstrap", basic("mallory", "s3cret:with:colons")), AUTH)).status, 401);
  const ok = await handleRequest(req("/api/bootstrap", basic("jeff", "s3cret:with:colons")), AUTH);
  assert.equal(ok.status, 200);
});
