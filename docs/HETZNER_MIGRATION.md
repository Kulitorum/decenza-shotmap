# Hetzner Migration Plan (AWS → Hetzner `plc-community`)

Status: **Cut over 2026-12-03 14:04 UTC — live on `plc-community`.** AWS kept idle for rollback
(Phase 7 pending). Server operations: `C:/CODE/Hetzner/runbooks/DECENZA.md`.
Replaces the 2026-06-12 draft (new VM, PostgreSQL, Docker, Cloudflare), which predated
the FCM / device-state features and was never started.

Scope: move the entire `decenza-shotmap` backend (REST API, WebSocket relay, data,
files, scheduled export) off AWS serverless onto the existing Hetzner server
`plc-community` (49.13.222.98), **without requiring a Decenza or DecenzaPocket release**.

### Resume here (new session — read this first)
1. **This doc is the source of truth.** Decisions (§9): existing server · SQLite ·
   systemd-native behind the shared Caddy · keep Route 53 · no CDN · clean-cut shot history.
2. **Server rules live in `C:/CODE/Hetzner`** (read its `AGENTS.md`,
   `runbooks/NEW_SERVICES_AND_PORTS.md`, `runbooks/APPLICATION_PERMISSIONS.md`).
   The server is shared with unrelated production apps: never restart/reload anything
   but Decenza without validating the full Caddy config first.
3. **Next action = Phase 2** (§6): implement the Node service on a branch in this repo.
4. **Never break the hostname constraint (§0).**

---

## 0. The one thing that must not break

Installed clients use fixed hostnames:

- `https://api.decenza.coffee/v1/*` — REST
- `wss://ws.decenza.coffee` — WebSocket (live shot feed **and** tablet↔phone relay)
- `https://decenza.coffee` (+ `www.`) — SPA, `/api/shots-latest.json`, `/library/thumbnails/*`

All JSON shapes in `docs/api.md` and the WebSocket message shapes stay identical.
Cutover is a Route 53 record change; old app versions follow it automatically.

---

## 1. Current architecture (AWS, measured 2026-12-03)

| Concern | AWS | Volume (Nov 2026) |
|---|---|---|
| REST | HTTP API `wg9uieou73` → Lambdas, 15 routes (§3) | ingest 7.1k, stats 2.3k, rest tiny |
| WebSocket | WS API `oz50thaf42` → `wsConnect`/`wsDisconnect`/`wsMessage` | ~12 M messages, almost all useless `status_push` |
| Data | DynamoDB, 10 tables | largest: shots-raw 34k items / 9 MB, shots-agg 56k / 5 MB |
| Site | S3 + CloudFront `E1TPCO4YL2KOGA` | 28k requests / 103 MB |
| Export | EventBridge `rate(1 minute)` → `exportShots` → S3 `api/shots-latest.json` | 43k runs |
| Files | website bucket `library/thumbnails/*`; bucket `decenza-de1-translations` | small |
| Push | FCM HTTP v1 (`shared/fcm.ts`) on isAwake change | 13 tokens |
| DNS | Route 53 zone `decenza.coffee` | |
| Secrets | Lambda env `GITHUB_PAT`, `FCM_SERVICE_ACCOUNT_JSON` | |

Unused leftovers in the account: WS API `remote-ws-api`, `remote-*` Lambdas,
tables `remote_codes`, `remote_sessions` (all empty / zero invocations). Not migrated.

---

## 2. Target architecture

```
Route 53 (unchanged zone)  decenza.coffee, www., api., ws.  →  49.13.222.98 / IPv6
                                      │
                    plc-community: shared Caddy (:443, auto-TLS)
                      ├─ decenza.coffee, www.   file_server /opt/decenza/current/web
                      │                         + /api/shots-latest.json, /library/thumbnails/*
                      │                           from /opt/decenza/data/public
                      ├─ api.decenza.coffee  →  127.0.0.1:<port>
                      └─ ws.decenza.coffee   →  127.0.0.1:<port>  (WebSocket upgrade)
                                      │
                    decenza.service (systemd, user `decenza`, Node 22)
                      ├─ HTTP routes (same paths/shapes as API Gateway)
                      ├─ ws server, in-process connection Map (no table)
                      ├─ 1-minute export timer (in process)
                      └─ SQLite  /opt/decenza/data/decenza.db  (WAL)
```

- **One Node process replaces all Lambdas.** Handler bodies are reused; only the
  event/response adapter changes. Node 22 is already on the host (`node:sqlite`
  or `better-sqlite3` — pick one in Phase 2; prefer no native build if `node:sqlite`
  is stable enough on 22.x).
- **SQLite replaces DynamoDB.** Data is tiny; one writer process. Same pattern Triango
  uses on this host.
- **Shared Caddy replaces API Gateway, CloudFront and ACM.** Add three site blocks only;
  preserve every unrelated route (see Hetzner runbooks).
- **No CDN.** Measured site traffic is ~1 request/minute; Caddy serves it directly.
- **Route 53 stays** (US$0.50/month); only A/AAAA records change at cutover.
- **Port:** pick an unused loopback port at deploy time and record it in
  `C:/CODE/Hetzner/firewall/PORTS.md`. No new public port (443 already open).

Layout follows the server's model: root-owned code in `/opt/decenza/releases/<id>`
with `/opt/decenza/current` symlink; private state in `/opt/decenza/data` owned by
`decenza`; secrets in a root-owned `EnvironmentFile` readable only by the service;
permissions normalized by `/usr/local/sbin/hetzner-app-permissions` (add a policy).

---

## 3. Route / code mapping

| AWS route | Handler | Change |
|---|---|---|
| `POST /v1/shots` | ingestShot | db calls; broadcast via in-proc Map |
| `GET /v1/stats` | getStats | compute with SQL `GROUP BY` (drop shots-agg) |
| `GET /v1/shots/recent` | getRecentShots | db |
| `POST /v1/crash-report` | crashReport | unchanged logic, PAT from env file |
| `POST/GET /v1/library/entries`, `GET/DELETE /v1/library/entries/{id}`, `POST …/{id}/download`, `POST …/{id}/flag` | library* | db; thumbnails `fs` instead of S3 |
| `GET /v1/translations/upload-url` | translationUploadUrl | return a short-lived signed URL to our own `PUT` route (client just PUTs to the returned URL) |
| `GET /v1/translations/languages[/{code}]` | translation* | read from disk |
| `GET /v1/device-state` | getDeviceState | db + live-connection token check |
| `$connect/$disconnect/$default` | ws* | `ws` server; connection Map replaces `ws-connections` |
| EventBridge 1 min | exportShots | in-process timer writing to `data/public/api/` |

Verify every shape against `docs/api.md` and the clients before cutover. Keep CORS
(`CORS_ORIGIN`), rate limits, idempotency and CloudFront's security headers (move the
`aws_cloudfront_response_headers_policy` values into the Caddy site block).

### Relay change shipped with the move: controller presence

Decenza PR `relay-presence-status-push` (Kulitorum/Decenza) makes the tablet push status
only while a phone watches, if the relay announces `{"type":"controllers","count":N}`
to the **device** connection(s) of a `device_id`:
- right after a device `register` (current controller count for that device);
- whenever a controller registers or disconnects for that device.

Without the announcement the tablet keeps the old 5 s push, so client and server can
ship in either order. With count 0 the tablet still pushes **isAwake changes** — the
relay must keep caching them (`device-state`) and sending FCM on a change.

---

## 4. Data inventory

| Source | Action |
|---|---|
| `library` (30 items) + `library/thumbnails/*` | **Migrate**; final delta at cutover |
| `library-deletions` (TTL 30 d, currently empty) | Migrate if non-empty |
| `fcm-tokens` (13) | **Migrate** (else wake notifications stop until phones re-register) |
| `device-state` (56) | Migrate (cheap; avoids a spurious first FCM per device) |
| `decenza-de1-translations/*` | **Migrate** to disk |
| `cities` (127) | Re-seed via `scripts/seed_cities.ts` |
| `shots-raw`, `shots-agg` | **Clean cut**: not migrated; map refills from live ingest |
| `ws-connections`, `idempotency`, `rate-limit` | Ephemeral: not migrated |
| Secrets `GITHUB_PAT`, `FCM_SERVICE_ACCOUNT_JSON` | Copy from Lambda config straight into the server env file without printing; rotate the PAT afterwards |

---

## 5. Phased runbook

**Phase 1 — Prepare (no client impact)**
- Lower TTL on `decenza.coffee`, `www.`, `api.`, `ws.` records to 60 s.
- Pick loopback port; create `decenza` account and `/opt/decenza` layout; permission policy.

**Phase 2 — Build (this repo, branch)**
- `backend/server/`: Node HTTP + `ws` server, adapters around existing handler bodies.
- `backend/shared/db.ts`: SQLite implementation of `dynamo.ts`'s functions, same signatures.
- Controller-presence messages (§3). Storage via `fs`. In-process export timer.
- Local tests: existing scripts (`send_test_shot`), WS relay smoke, library upload,
  translation upload, FCM dry-run.

**Phase 3 — Deploy on staging hostname**
- Release to `/opt/decenza/releases/<id>`; systemd unit; Caddy site for a temporary
  name (e.g. `staging.decenza.coffee` → server). Validate full Caddyfile before reload.
- Import library/thumbnails/translations/fcm-tokens/device-state; seed cities.

**Phase 4 — Validate**
- Every REST route and shape; SPA; screensaver JSON; security headers; CORS.
- Real tablet + phone through the relay: register, command, status, screen relay
  (binary), FCM wake notification, `/v1/device-state`.

**Phase 5 — Cutover**
- Final library/fcm delta; switch A/AAAA for the four names to the server;
  Caddy obtains certificates on first hit (pre-warm). Watch logs.

**Phase 6 — Backups and monitoring**
- Nightly SQLite `.backup` to the private volume; test restore. Add uptime checks.

**Phase 7 — Decommission AWS** after a 1–2 week rollback window (rollback = DNS back):
remove the stack (Terraform), archive then delete buckets, delete the leftover
`remote-*` resources, revoke the `decenza-deploy` keys. Keep Route 53.

---

## 6. Risks

- **Shared host.** A Decenza fault must not affect COBOD/other apps: systemd memory
  and task limits, non-root user, loopback only, Caddy validated before reload.
- **Single server.** No multi-AZ; recovery is backups + redeploy. Acceptable at this traffic.
- **Relay regression.** Gate cutover on a real tablet↔phone test (Phase 4).
- **Disk.** Root had ~32 GB free on 2026-12-03; the attached volume is 94% full — keep
  Decenza data on root.
- **Secrets on disk.** Env file root-owned, mode 0640 group `decenza` or via
  systemd `LoadCredential`; never in the repo or logs.

---

## 7. Cost

AWS: ~US$25–30/month (Nov 2026 incl. tax), growing with installed tablets because
every WebSocket message is billed. Hetzner: no added cost on the existing server;
Route 53 US$0.50/month remains.

---

## 9. Decisions (2026-12-03, user)

- **Host:** existing `plc-community`, not a new VM.
- **Database:** SQLite.
- **Packaging:** systemd-native behind the shared Caddy; no Docker.
- **DNS/CDN:** keep Route 53; no CDN (traffic too low to need one).
- **Shot history:** clean cut (unchanged from June).
- **Client side:** Decenza PR for controller presence, reviewed by Jeff (Decenza's main developer).
