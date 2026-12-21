# MateView

Read-only, mobile-friendly EV data dashboard. Runs as a Docker container
next to your EV logger on the homelab, queries its Postgres database
(a compatible schema) with a SELECT-only user,
Expose it externally only behind your own reverse proxy / VPN with authentication.
Nothing here writes to the database.

**Live demo (mock data, no database):**
https://sogajeffrey.github.io/MateView/

> **Unsupported integration:** MateView reads a compatible Postgres schema
> directly. That schema is another project's internal storage, not a public
> interface — it can change without notice and break this dashboard.
> Existing installs keep working unchanged (your current `DATABASE_URL`
> and read-only user are untouched); only new-install examples changed.

## Why build a new frontend?

The upstream logger is excellent at collecting data, but its bundled Grafana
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
  don't always follow your logger settings.
- **Read-only by design.** This dashboard connects with a SELECT-only
  Postgres user and has no write path at all, so exposing it (behind
  your reverse proxy) can't endanger the source database or the cars'
  history. Grafana, by contrast, is an admin surface.
- **One small container.** No Grafana provisioning, no dashboard JSON to
  maintain across logger upgrades — the queries live in this repo and
  are versioned with the UI.

So this project rebuilds every bundled Grafana dashboard as one
mobile-first PWA: same Postgres data, same definitions (consumption,
degradation, AC/DC split), but readable on a phone, with both cars one tap
apart. The logger + Grafana keep doing what they're good at — logging and
deep-dive analysis; this is the everyday front door.

<p>
  <img src="docs/dashboard-desktop-v2.svg" alt="MateView EV dashboard on desktop (mock data)" width="720">
</p>
<p>
  <img src="docs/dashboard-mobile-v2.svg" alt="MateView EV dashboard on mobile (mock data)" width="320">
</p>

> Status (Dec 19, 2026): live mode verified against a production 2-car
> a production logger DB, schema as of Dec 2026 (bootstrap ~14s cold, then served from a
> stale-while-revalidate cache); mock mode is clearly labelled and never
> presented as live.

## Architecture

```
Phone/browser ──HTTPS──> your reverse proxy / VPN (authenticated)
                                                  ▼
                                               mateview container (:8080)
                                                  │  static frontend (public/)
                                                  │  /api/* read-only JSON
                                                  ▼  Docker network, no TLS needed
                                               Logger Postgres (SELECT-only user)
```

## Deploy (Portainer)

Image is built by GitHub Actions and published to GHCR:
`ghcr.io/sogajeffrey/mateview:latest`
(multi-arch amd64+arm64; also `main`, `sha-<short>`, and semver tags on `v*`).

1. **Read-only DB user** (once): run `sql/readonly-user.sql` against
   your existing logger database with a real password. First replace
   `YOUR_DATABASE` in `sql/readonly-user.sql` and `compose.example.yml`
   with that database's name, e.g.
   `docker exec -it database psql -U YOUR_DB_USER -d YOUR_DATABASE -c "..."`.
   Verify SELECT works and INSERT is denied.
2. **Add the service** from `compose.example.yml` to your logger stack
   so it shares the Docker network with Postgres. Set:
   - `DATABASE_URL=postgres://mateview_ro:<password>@database:5432/YOUR_DATABASE`
     (host = your Postgres service/container name)
3. **Verify**: `curl http://<host>:8080/api/health` → `mock:false`.
   Open the UI, check the live badge, compare one drive and one charge
   against Grafana, confirm both cars appear.
4. **Expose** (optional): put it behind your reverse proxy / VPN with
   authentication. ⚠️ Location history is sensitive — never port-forward
   8080 to the internet without auth in front.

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
| `test/` | 15 tests: mock fallback, 404/405, param clamping, no-write/no-tokens SQL audit, Access gate |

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

- `public/index.html` is the full single-file dashboard (all views,
  charts, PWA), served
  same-origin with `__MATEVIEW_API__` flipped on by `server.js`. The API
  implements its exact contract: `GET /api/bootstrap`,
  `/api/drives/:id/positions`, `/api/charges/:id/curve`,
  `/api/charging-curve?car_id=`, `/api/positions?car_id=&days=`,
  `/api/health`, plus `/manifest.webmanifest`, `/icon.svg`, `/sw.js`
  (service worker never caches `/api/*`).
- Mock mode: `/api/bootstrap` returns a labelled `source:"mock"` payload,
  so the UI falls back to its richer built-in mock dataset. Detail
  endpoints return shape-complete mock points.
- Live mode queries are read-only (never `private.tokens`, never
  `cars.version`; drive energy = range delta x `cars.efficiency`;
  AC/DC from `charges.charger_phases`, NULL/0 = DC; geofence name over
  address; status is last-known from `positions`) and were verified
  Dec 19, 2026 against a production 2-car logger database (compatible schema).
  Bootstrap is one large payload (drives/charges capped at 10k rows,
  daily positions 5 years), served from a stale-while-revalidate cache
  after the first cold load.
- Bootstrap includes VIN/eid/vid (the UI displays them). Trimming those
  is possible but would change the frontend contract.
- Backup: Postgres stays homelab-owned; scheduled encrypted B2 backup
  applies to the source DB. The dashboard container is stateless.

## Authentication

Optional built-in HTTP Basic Auth: set both `DASHBOARD_USER` and
`DASHBOARD_PASSWORD` and the frontend + `/api/*` require credentials
(constant-time compare). `/api/health` stays public for the Docker
healthcheck. If unset, auth is disabled and the server logs a warning —
in that case keep it on your LAN/VPN or behind an authenticated proxy
(recommended either way;
Basic Auth over plain HTTP on a LAN is only as safe as the network).

## License

AGPL-3.0-or-later — see [LICENSE](LICENSE). MateView is an independent project, not affiliated with or endorsed by Tesla, Inc. or any EV logging project. It reads a compatible Postgres schema read-only; schema changes upstream may break it without notice.
