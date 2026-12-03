# decenza-shotmap

Backend for **decenza.coffee** — the real-time espresso "shot map" plus the shared community
services the Decenza DE1 app depends on: widget/theme **Library** sharing, **crash reporting**
(→ GitHub issues), **shot ingest/stats**, **translations**, and the tablet↔phone **WebSocket relay**.

The Decenza Qt client (`C:\CODE\Decenza`) is only a *consumer* of this backend. It reaches these
hosts by name: `https://api.decenza.coffee/v1/*`, `wss://ws.decenza.coffee`, `https://decenza.coffee`.

---

## 🚧 Active work: AWS → Hetzner migration

This backend is being migrated **off AWS serverless onto the existing Hetzner server
`plc-community`** (managed from `C:/CODE/Hetzner`). **Read [`docs/HETZNER_MIGRATION.md`](docs/HETZNER_MIGRATION.md) first** — it is
the source of truth: runbook, route mapping, data inventory, risks and decisions.

**Decisions (2026-12-03, replacing the June draft):**
- DB: DynamoDB → **SQLite** — implement `backend/shared/dynamo.ts`'s functions in `db.ts`, *same signatures*.
- Packaging: **systemd-native** Node service behind the server's shared Caddy; no Docker.
- DNS: keep **Route 53**; no CDN.
- Shot history: **clean cut**. Thumbnails/translations: local disk.

**Hard constraint:** keep `decenza.coffee` / `api.` / `ws.` identical → cutover is a DNS repoint,
**no DE1 client release**. The client repo needs zero edits. API JSON shapes in `docs/api.md` must
stay backward-compatible — installed apps depend on them. Do not break this.

**Progress / where to resume:**
- ✅ Migration plan + decisions — done (`docs/HETZNER_MIGRATION.md`).
- ✅ **Live on Hetzner since 2026-12-03 14:04 UTC** (DNS switched; see `C:/CODE/Hetzner/runbooks/DECENZA.md`).
  Remaining: nightly SQLite backup; decommission AWS after the rollback window.
- ✅ Phase 2 — build the new backend on a branch: `shared/db.ts` (SQLite) · Node
  HTTP app mapping `infra/api_gateway.tf` routes 1:1 (CORS, multipart library upload, raw-PNG
  thumbnail PUT) · `ws` server with an **in-process connection `Map`** (port `lambdas/wsMessage.ts`
  + `shared/broadcast.ts`) plus the `controllers` presence message · disk-backed
  thumbnails/translations · in-process 1-minute screensaver export.
- ✅ Phases 1/3–5 — server setup and cutover (no staging hostname, by user choice) on `plc-community` (SSH from this PC
  already works; see `C:/CODE/Hetzner`). DNS stays in Route 53 (profile `decenza`).

---

## Architecture (current, AWS)

- API Gateway (HTTP + WebSocket) → 18 Node 22 Lambdas (`backend/lambdas/*.ts`, esbuild → `dist/*.mjs`).
- DynamoDB ×10 tables; access layer in `backend/shared/dynamo.ts`; record types in `backend/shared/types.ts`.
  Most tables are ephemeral (`ws-connections`, `idempotency`, `rate-limit`) or regenerable
  (`cities` re-seeded, `shots-agg` derived); the only durable data is **library** (+ S3 thumbnails)
  and the **translations** bucket.
- S3 + CloudFront: React SPA (`frontend/`), screensaver `api/shots-latest.json`, `library/thumbnails/*`.
- Separate S3 bucket `decenza-de1-translations` (presigned PUT upload + public GET).
- Route 53, ACM, EventBridge (`rate(1 minute)` → `exportShots` Lambda).
- Terraform in `infra/` (`hashicorp/aws ~> 5.0`); region `eu-north-1`, AWS profile `decenza`.
- Secret: `GITHUB_PAT` (crash report → GitHub issue), env var on the `crash_report` Lambda.

## Repo layout

- `backend/lambdas/*.ts` — one handler per route. **Authoritative route list: `infra/api_gateway.tf`.**
- `backend/shared/` — `dynamo.ts` (DB access), `types.ts`, `broadcast.ts` (WS push), `validate.ts` (Zod), `cities.ts`.
- `frontend/` — Vite + React + MapLibre SPA.
- `infra/*.tf` — Terraform for AWS (to be re-authored for Hetzner under `infra-hetzner/`).
- `scripts/` — `deploy_infra.{sh,ps1}`, `seed_cities.ts`, `send_test_shot.{sh,ps1}`.
- `docs/` — `architecture.md`, `api.md`, `ops.md`, `screensaver-api.md`, **`HETZNER_MIGRATION.md`**.

## Build / dev (current AWS flow — see `docs/ops.md`)

- Backend: `cd backend && npm ci && npm run build` (esbuild → `dist/*.mjs`).
- Deploy infra + lambdas: `./scripts/deploy_infra.sh` (Terraform). Frontend: `npm run build` + `aws s3 sync`.
- Smoke test a shot: `./scripts/send_test_shot.sh https://api.decenza.coffee`.

## Conventions

- Node 20, TypeScript, ESM (local imports use `.js` specifiers). Zod for all input validation.
- During the migration, keep new DB function signatures identical to `shared/dynamo.ts` so the
  handlers change as little as possible.
- Keep API responses backward-compatible with `docs/api.md` — the shipped DE1 app parses these exact shapes.
