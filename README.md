# TeslaMate Dashboard — Cloudflare Workers

Read-only TeslaMate dashboard on Cloudflare Workers (free plan), querying the
homelab TeslaMate Postgres through **Cloudflare Tunnel + Hyperdrive**.
No inbound ports on the homelab. Nothing here writes to the database.

> Status: **local Docker is the chosen path (Dec 19, 2026)** — homelab Postgres
> has no TLS, which Hyperdrive requires. Live mode not yet tested against
> Jeff's actual TeslaMate DB.

## Architecture

```
Phone/browser ──HTTPS──> Cloudflare Access ──> Worker (this repo)
                                                  │  static frontend (public/)
                                                  │  /api/* read-only JSON, 60s edge cache
                                                  ▼
                                               Hyperdrive (pooling + query cache)
                                                  ▼
                                               Cloudflare Tunnel (outbound from homelab)
                                                  ▼
                                               TeslaMate Postgres (homelab, SELECT-only user)
```

Free-plan fit: Workers 100k req/day, Hyperdrive included (100k queries/day),
Tunnel free, Access free for personal use. Personal traffic is far below limits.
The real constraints are homelab power/uplink/Postgres uptime (single point of
failure) and first-load payload size — hence per-view endpoints + 60s caching
instead of one giant bootstrap. When the homelab is down the API serves
clearly-labelled mock data with an error banner, never fake "live" data.

## What's here

| Path | Purpose |
|---|---|
| `src/index.js` | Worker: `/api/health`, `/api/cars`, `/api/bootstrap`, `/api/<view>?car=&days=` for all 21 TeslaMate views; GET-only, param-clamped, Access-email gate, edge cache |
| `src/queries.js` | Read-only SQL per view (km/°C/kWh as stored; never `private.tokens`, never `cars.version`) |
| `src/mock.js` | Deterministic labelled mock fallback |
| `public/index.html` | Mobile frontend (car/range selectors, view nav, mi conversion) |
| `sql/readonly-user.sql` | SELECT-only DB user + statement timeout |
| `wrangler.toml` | Assets + vars; Hyperdrive block commented until created |
| `test/worker.test.js` | 8 tests: mock fallback, 404/405, param clamping, no-write/no-tokens SQL audit, Access gate |

Views: overview, charge-level, charges, charge-details, charging-stats,
battery-health, projected-range, drive-stats, drives, drive-details,
efficiency, locations, mileage, states, statistics, temperatures, timeline,
trip, updates, vampire-drain, visited. (Detail/stats views currently alias to
their base query — see Limitations.)

## Local dev (mock, no DB needed)

```bash
npm install
npm test
cp .dev.vars.example .dev.vars   # MOCK_MODE=1
npx wrangler dev                 # http://localhost:8787
```

## Jeff's setup steps (in order)

1. **Read-only DB user** on the homelab Postgres:
   edit the password in `sql/readonly-user.sql`, run it against `teslamate`.
2. **Tunnel**: in Cloudflare Zero Trust → Networks → Tunnels, create a tunnel,
   run `cloudflared` on the homelab (Docker/Portainer is fine), and add a
   private hostname route e.g. `teslamate-db.YOURDOMAIN → tcp://database:5432`
   (use your TeslaMate Postgres service name). No router port-forwarding.
3. **Hyperdrive**:
   ```bash
   npx wrangler hyperdrive create teslamate \
     --connection-string="postgres://teslamate_ro:PASSWORD@teslamate-db.YOURDOMAIN:5432/teslamate"
   ```
   Paste the returned id into the `[[hyperdrive]]` block in `wrangler.toml`
   and uncomment it. The password lives only in Hyperdrive config — never commit it.
4. **Access first, then deploy**: Zero Trust → Access → Applications → add
   self-hosted app for your dashboard hostname, policy = your email only.
   Optionally also set `ALLOWED_EMAILS` in `wrangler.toml` as a second gate.
   ⚠️ Bootstrap/location history is sensitive — do not deploy publicly without Access.
5. **Deploy**:
   ```bash
   npx wrangler deploy
   curl https://YOUR-HOST/api/health   # expect hyperdrive:true, mock:false
   ```
6. Verify live badge in UI, compare a drive/charge against Grafana, then
   add to phone home screen.

## Limitations / next steps

- The existing Muse space (`teslamate-dashboard`) is a richer single-file
  frontend (22 views incl. Deploy, PWA, charts, detail endpoints, bootstrap
  contract). Its source isn't extractable through artifact tools here, so
  `public/index.html` is a functional port of the core views, not a byte-copy.
  Drop-in path: export that `index.html`, replace `public/index.html`, flip
  `__TM_API__`, and expand `/api/bootstrap` + detail endpoints
  (`/api/drives/:id/positions`, `/api/charges/:id/curve`,
  `/api/charging-curve`, `/api/positions`) to the documented contract.
- Derived math to preserve in that expansion: drive energy = range delta ×
  `cars.efficiency`; AC/DC from `charges.charger_phases` (NULL/0 = DC);
  geofence name over address; incomplete drives/charges excluded from totals;
  status fields are last-known from `positions`, not live.
- Consider trimming VIN/eid/vid from bootstrap and excluding `/api/*` from any
  service-worker cache.
- Backup: Postgres stays homelab-owned; scheduled encrypted B2 backup applies
  to the TeslaMate DB, not the Worker (stateless).
- Rollback: `npx wrangler rollback`, or set `MOCK_MODE=1` to instantly stop DB queries.


## Local Docker deploy (chosen path)

GitHub Actions (`.github/workflows/docker.yml`) builds multi-arch
(amd64+arm64) on push to `main` / `v*` tags and publishes to
`ghcr.io/sogajeffrey/teslamate-dashboard:latest` (+ branch/sha/semver tags).
First run: make the GHCR package public (or `docker login ghcr.io` in
Portainer) so the homelab can pull it.

Portainer: add service from `compose.example.yml` to the TeslaMate stack
(same Docker network as Postgres), set `DATABASE_URL` with the
`teslamate_ro` password and your Postgres service name as host, deploy,
then `curl http://<host>:8080/api/health` — expect `mock:false`.
Expose externally only via Cloudflare Tunnel HTTP route + Access
(email policy); never port-forward 8080. `ALLOWED_EMAILS` checks the
Cloudflare Access email header as a second gate.
