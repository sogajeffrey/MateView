# MateView

Read-only, mobile-friendly TeslaMate dashboard. Runs as a Docker container
next to TeslaMate on the homelab, queries Postgres with a SELECT-only user,
and is exposed externally only through Cloudflare Tunnel + Access.
Nothing here writes to the database.

**Live demo (mock data, no database):**
https://sogajeffrey.github.io/mateview/

## Why build a new frontend?

TeslaMate is excellent at collecting data, but its bundled Grafana
dashboards were designed for a desktop monitor, not a phone. In practice:

- **Grafana is painful on mobile.** Tiny tap targets, panels that need
  pinch-zooming, dashboards that assume a wide screen. Checking "how much
  did that drive cost?" from the couch or the car means fighting the UI.
- **The data is scattered across ~20 dashboards.** Overview, drives,
  charges, battery health, vampire drain, visited places — each a separate
  Grafana board with its own variables and time picker. There's no single
  place that answers "how are my cars doing?" at a glance.
- **Grafana is a general tool, not a car app.** No car render, no
  plain-English labels, raw table/column names in places, and units that
  don't always follow your TeslaMate settings.
- **Read-only by design.** This dashboard connects with a SELECT-only
  Postgres user and has no write path at all, so exposing it (behind
  Cloudflare Access) can't endanger the TeslaMate database or the cars'
  history. Grafana, by contrast, is an admin surface.
- **One small container.** No Grafana provisioning, no dashboard JSON to
  maintain across TeslaMate upgrades — the queries live in this repo and
  are versioned with the UI.

So this project rebuilds every bundled Grafana dashboard as one
mobile-first PWA: same Postgres data, same definitions (consumption,
degradation, AC/DC split), but readable on a phone, with both cars one tap
apart. TeslaMate + Grafana keep doing what they're good at — logging and
deep-dive analysis; this is the everyday front door.

<p>
  <img src="docs/dashboard-desktop-v2.svg" alt="TeslaMate dashboard on desktop (mock data)" width="720">
</p>
<p>
  <img src="docs/dashboard-mobile-v2.svg" alt="TeslaMate dashboard on mobile (mock data)" width="320">
</p>

> Status (Dec 19, 2026): local Docker is the chosen path — homelab Postgres
> has no TLS, which Cloudflare Hyperdrive requires. The Worker/Hyperdrive
> variant is kept in this repo as an alternative (see bottom). Live mode
> verified Dec 19, 2026 against a production 2-car TeslaMate 4.5.0 DB
> (bootstrap ~14s cold, cached 60s in-process); mock mode is clearly
> labelled and never presented as live.

## Architecture

```
Phone/browser ──HTTPS──> Cloudflare Access ──> Cloudflare Tunnel (outbound)
                                                  ▼
                                               mateview container (:8080)
                                                  │  static frontend (public/)
                                                  │  /api/* read-only JSON
                                                  ▼  Docker network, no TLS needed
                                               TeslaMate Postgres (SELECT-only user)
```

## Deploy (Portainer)

Image is built by GitHub Actions and published to GHCR:
`ghcr.io/sogajeffrey/mateview:latest`
(multi-arch amd64+arm64; also `main`, `sha-<short>`, and semver tags on `v*`).

> First time only: add `.github/workflows/docker.yml` via the GitHub web UI
> (the Muse GitHub integration cannot push workflow files), wait for the
> Actions run to go green, then make the GHCR package public
> (Profile → Packages → mateview → Package settings) or
> `docker login ghcr.io` on the homelab.

1. **Read-only DB user** (once): run `sql/readonly-user.sql` against the
   `teslamate` database with a real password, e.g.
   `docker exec -it database psql -U teslamate -d teslamate -c "..."`.
   Verify SELECT works and INSERT is denied.
2. **Add the service** from `compose.example.yml` to your TeslaMate stack
   so it shares the Docker network with Postgres. Set:
   - `DATABASE_URL=postgres://teslamate_ro:<password>@database:5432/teslamate`
     (host = your Postgres service/container name)
   - `ALLOWED_EMAILS=you@example.com` (second gate behind Access)
3. **Verify**: `curl http://<host>:8080/api/health` → `mock:false`.
   Open the UI, check the live badge, compare one drive and one charge
   against Grafana, confirm both cars appear.
4. **Expose**: Cloudflare Tunnel public hostname (e.g.
   `tesla.example.com`) → `http://mateview:8080`, plus a
   Cloudflare Access application on that hostname, policy = your email only.
   ⚠️ Location history is sensitive — never port-forward 8080 and never
   publish the hostname without Access.

Rollback: pin the previous `sha-<short>` image tag in Portainer, or set
`MOCK_MODE=1` to instantly stop DB queries.

## Environment variables

| Var | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | — | Postgres connection string (read-only user) |
| `PGHOST`/`PGPORT`/`PGUSER`/`PGPASSWORD`/`PGDATABASE` | — | Alternative to `DATABASE_URL` |
| `PORT` | `8080` | HTTP listen port |
| `MOCK_MODE` | `1` if no DB configured, else `0` | Force labelled mock data |
| `DASHBOARD_USER` / `DASHBOARD_PASSWORD` | unset (auth off) | HTTP Basic Auth for frontend + API (health stays public) |
| `ALLOWED_EMAILS` | empty (allow all) | Comma list checked against the Cloudflare Access email header |
| `CACHE_TTL_SECONDS` | `0` local / `60` Worker | API cache hint |

## What's here

| Path | Purpose |
|---|---|
| `server.js` | Node HTTP server for the Docker image (serves `public/`, routes `/api/*`) |
| `Dockerfile` | multi-stage: node:24-alpine deps → gcr.io/distroless/nodejs24-debian12:nonroot runtime (no shell), healthcheck via node fetch |
| `compose.example.yml` | Portainer/stack service example |
| `.github/workflows/docker.yml` | Build + publish GHCR image on push to `main`, `v*` tags, manual dispatch |
| `src/index.js` | API handler shared by server + Worker: `/api/health`, `/api/cars`, `/api/bootstrap`, `/api/<view>?car=&days=` for all 21 views; GET-only, param-clamped, Access-email gate |
| `src/queries.js` | Read-only SQL per view (km/°C/kWh as stored; never `private.tokens`, never `cars.version`) |
| `src/mock.js` | Deterministic labelled mock fallback |
| `public/index.html` | Mobile frontend (car/range selectors, view nav, mi conversion) |
| `sql/readonly-user.sql` | SELECT-only DB user + statement timeout |
| `test/worker.test.js` | 8 tests: mock fallback, 404/405, param clamping, no-write/no-tokens SQL audit, Access gate |

Views: overview, charge-level, charges, charge-details, charging-stats,
battery-health, projected-range, drive-stats, drives, drive-details,
efficiency, locations, mileage, states, statistics, temperatures, timeline,
trip, updates, vampire-drain, visited. (Detail/stats views currently alias
to their base query — see Limitations.)

## Local dev (mock, no DB needed)

```bash
npm install
npm test
MOCK_MODE=1 npm start            # http://localhost:8080
# or: docker build -t mateview . && docker run -p 8080:8080 -e MOCK_MODE=1 mateview
```

## Limitations / next steps

- The real Space frontend is now ported: `public/index.html` is the full
  single-file dashboard (all views incl. Deploy, charts, PWA), served
  same-origin with `__TM_API__` flipped on by `server.js`. The API
  implements its exact contract: `GET /api/bootstrap`,
  `/api/drives/:id/positions`, `/api/charges/:id/curve`,
  `/api/charging-curve?car_id=`, `/api/positions?car_id=&days=`,
  `/api/health`, plus `/manifest.webmanifest`, `/icon.svg`, `/sw.js`
  (service worker never caches `/api/*`).
- Mock mode: `/api/bootstrap` returns a labelled `source:"mock"` payload,
  so the UI falls back to its richer built-in mock dataset. Detail
  endpoints return shape-complete mock points.
- Live mode is implemented from the Space's reference server SQL
  (read-only; never `private.tokens`, never `cars.version`; drive energy
  = range delta x `cars.efficiency`; AC/DC from `charges.charger_phases`,
  NULL/0 = DC; geofence name over address; status is last-known from
  `positions`) but has **not yet been verified against a production
  TeslaMate DB** — first deploy should compare a drive/charge against
  Grafana. Bootstrap is one large payload (drives/charges capped at
  10k rows, daily positions 5 years) with no server-side caching yet.
- Bootstrap includes VIN/eid/vid (the UI displays them). Trimming those
  is possible but would change the frontend contract.
- Backup: Postgres stays homelab-owned; scheduled encrypted B2 backup
  applies to the TeslaMate DB. The dashboard container is stateless.

## Authentication

Optional built-in HTTP Basic Auth: set both `DASHBOARD_USER` and
`DASHBOARD_PASSWORD` and the frontend + `/api/*` require credentials
(constant-time compare). `/api/health` stays public for the Docker
healthcheck. If unset, auth is disabled and the server logs a warning —
in that case put Cloudflare Access in front (recommended either way;
Basic Auth over plain HTTP on a LAN is only as safe as the network).

## Alternative: Cloudflare Workers + Hyperdrive

Kept for reference (`wrangler.toml`, `npx wrangler dev/deploy`). Requires
TLS on Postgres: Hyperdrive refuses plaintext (`sslmode=disable` is not
supported). To use it: enable Postgres TLS with a cert whose SAN matches
the tunnel hostname, upload the CA to Cloudflare, create the Hyperdrive
config with `verify-full`, bind it in `wrangler.toml`, put Access in front
of the Worker hostname, then deploy. Health check:
`curl https://YOUR-HOST/api/health` → `hyperdrive:true, mock:false`.

## License

AGPL-3.0-or-later — see [LICENSE](LICENSE). MateView is an independent project, not affiliated with or endorsed by Tesla, Inc. or the TeslaMate project. TeslaMate is a trademark of its respective owners; used here only to describe compatibility.
