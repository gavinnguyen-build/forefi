# Deploy — Hetzner + Coolify + Cloudflare Tunnel

One Docker Compose stack: `infra/docker-compose.prod.yml`. Every service has its own Dockerfile and is
built from the **repo root** (the pnpm workspace and `packages/proto` are needed).

| Service | Dockerfile | Port | Published | Health |
| - | - | - | - | - |
| api (FastAPI) | `apps/api/Dockerfile` | 8787 | yes | `GET /health` — DB, Redis, background loops, executor |
| executor | `services/executor/Dockerfile` | 8790 | no | `GET /internal/health` — DB, Redis, last worker pass (`lastLoopAt`), router, signers, `oneTapRealMoney` |
| indexer | `services/indexer/Dockerfile` | 8793 (`INDEXER_HEALTH_PORT`) | no | `GET /health` — DB, Redis, `lastLoopAt` per loop |
| keepers | `services/keepers/Dockerfile` | 8794 (`KEEPERS_HEALTH_PORT`) | no | `GET /health` — DB, Redis, `lastLoopAt` per loop |
| positions | `services/positions/Dockerfile` | 8792 | no | `GET /health` |
| router (Rust gRPC) | `services/router/Dockerfile` | 8791 | no | TCP connect (gRPC `Health` is called by the executor) |
| admin (Next.js) | `apps/admin/Dockerfile` | 8796 | yes | HTTP answers (< 500; everything is behind Basic auth) |
| web (mobile app, static) | `apps/mobile/Dockerfile` (nginx) | 8080 | yes | `GET /healthz` |
| postgres (pgvector) / redis | images | — | no | `pg_isready` / `redis-cli ping` |
| migrate (one-shot) | `pgvector/pgvector:pg16` + `infra/migrate.sh` | — | — | exits 0 |

Networks: `backend` (services, with internet egress for RPC / venue APIs / Privy) and `data`
(Postgres + Redis, `internal: true`, no internet). Only api, admin and web publish ports, bound to
`BIND_ADDR` (default `127.0.0.1`) so only the tunnel / Coolify's proxy on the host reaches them.
All services `restart: unless-stopped`; app services wait for `migrate` to finish and for their
dependencies to be healthy.

**pnpm 12 (isolated `node_modules`)**: every Node image runs `pnpm fetch` first (store filled from the
lockfile alone — a cached layer, shared by all images through a BuildKit cache mount) and copies the repo.
The services (executor, indexer, keepers, positions) then run `pnpm --filter @forefi/<svc> deploy /out`:
a self-contained copy with only that service's dependency tree (workspace packages injected), placed at
`/repo/services/<svc>` next to `packages/proto` so repo-relative paths still resolve; they run
`node --import tsx src/main.ts`. Admin and web need a build step, so they use
`pnpm install --offline --frozen-lockfile --filter "@forefi/<app>..."` then `next build` /
`expo export`. `PNPM_CONFIG_STRICT_DEP_BUILDS=false` is set because `pnpm-workspace.yaml` still has an
unanswered `allowBuilds` entry (`@reown/appkit`); its build script is not run.

## 1. Server

1. Hetzner Cloud: CX32 or larger (4 vCPU / 8 GB — the Expo web build and the Rust build need the RAM),
   Ubuntu 24.04, your SSH key, firewall: allow **22 only** (no 80/443 needed with a tunnel).
2. Install Coolify: `curl -fsSL https://cdn.coollabs.io/coolify/install.sh | sudo bash`, open
   `http://<server-ip>:8000` once over an SSH tunnel (`ssh -L 8000:localhost:8000 root@<ip>`), create the admin.

## 2. Secrets

Create the production `.env` from `.env.example` (names only in git). Required in production:

| Name | What |
| - | - |
| `ENV=production` | set by compose too; turns on the production checks |
| `POSTGRES_PASSWORD` | random, 32+ chars |
| `INTERNAL_KEY` | random, 32+ chars (the executor refuses the dev value / short keys in production) |
| `SOLANA_RPC_URL`, `SOLANA_DEVNET_RPC_URL` | Helius / OrbitFlare (credit them in the submission) |
| `PM_AMM_CLUSTER` | `devnet` or `mainnet` |
| `JUPITER_API_KEY` | Jupiter Prediction API |
| `PRIVY_APP_ID`, `PRIVY_APP_SECRET`, `PRIVY_CLIENT_ID`, `PRIVY_AUTHORIZATION_PRIVATE_KEY`, `PRIVY_SIGNER_KEY_QUORUM_ID`, `PRIVY_SIGNER_POLICY_ID` | Privy (docs/venues/privy.md) |
| `ONE_TAP_REAL_MONEY=false` | **stays false until all four smoke steps pass** (scripts/smoke/README.md) |
| `PM_AMM_RESOLVER_KEY=/run/forefi-secrets/resolver.json` | Forefi's pm-AMM market authority (file in `infra/secrets/`) |
| `KEEPER_KEYPAIR=/run/forefi-secrets/keeper.json` | keeper fee payer for pm-AMM accrue (optional) |
| `ADMIN_PASSWORD` | admin Basic auth; unset = admin refuses to serve |
| `EXPO_PUBLIC_API_URL` | public URL of the API (baked into the web build), e.g. `https://api.forefi.app` |
| `EXPO_PUBLIC_PRIVY_APP_ID`, `EXPO_PUBLIC_PRIVY_CLIENT_ID`, `EXPO_PUBLIC_PRIVY_SIGNER_ID`, `EXPO_PUBLIC_PRIVY_POLICY_ID` | public Privy ids for the web build |
| `LITELLM_URL`, `LITELLM_KEY` | matcher (optional) |
| `HELIUS_WEBHOOK_SECRET` | positions webhooks (optional) |
| `PYTH_API_KEY` | price-feed crew markets (optional) |
| `CLOUDFLARE_TUNNEL_TOKEN` | only with the `tunnel` profile |

Never in production: `FOREFI_DEV_AUTH` (compose forces `0`), `FOREFI_DEV_SIGNER_KEYPAIR` (forced empty),
`FOREFI_DEV_WALLET`. Keypair files go in `infra/secrets/` on the server (`chmod 700` dir, `600` files),
mounted read-only at `/run/forefi-secrets`; never in git, never in the image (`.dockerignore`).

## 3. Coolify

1. **Projects → New → Resource → Docker Compose**, source = this Git repository (deploy key), branch `main`.
2. Compose file: `infra/docker-compose.prod.yml`, base directory `/`.
3. **Environment variables**: paste the production `.env` (Coolify writes it next to the compose file;
   the services read `../.env` via `env_file`). Mark secrets as secret.
4. Do **not** assign Coolify domains if you use Cloudflare Tunnel (below); the three published ports stay
   on `127.0.0.1`. (Alternative without a tunnel: set domains on api/admin/web in Coolify and open 80/443.)
5. Copy the keypair files to the server: `scp resolver.json root@<ip>:<coolify app dir>/infra/secrets/`.
6. Deploy. First build takes a while (pnpm fetch + Rust); later builds reuse the BuildKit caches.
   Watch: `migrate` exits 0, then every service turns healthy.

Manual equivalent (no Coolify):

```bash
git clone … forefi && cd forefi && cp .env.example .env && $EDITOR .env
mkdir -p infra/secrets && chmod 700 infra/secrets   # put keypair files here, chmod 600
docker compose -f infra/docker-compose.prod.yml --env-file .env up -d --build
docker compose -f infra/docker-compose.prod.yml ps   # all healthy
```

## 4. Cloudflare Tunnel

1. Cloudflare dashboard → **Zero Trust → Networks → Tunnels → Create** (cloudflared), copy the token.
2. Either run it on the host (`cloudflared service install <token>`) and route to
   `http://localhost:8787` / `:8796` / `:8080`, or as the compose service:
   `CLOUDFLARE_TUNNEL_TOKEN=… docker compose -f infra/docker-compose.prod.yml --profile tunnel up -d`
   and route to `http://api:8787`, `http://admin:8796`, `http://web:8080`.
3. Public hostnames, e.g. `api.forefi.app → api`, `app.forefi.app → web`, `admin.forefi.app → admin`.
   Put **Cloudflare Access** (email OTP / SSO) in front of the admin hostname in addition to Basic auth.
4. WebSockets (`/v1/ws`) work through the tunnel with no extra settings.
5. Set `EXPO_PUBLIC_API_URL=https://api.forefi.app` and rebuild `web`.

## 5. Migrations

`infra/migrate.sh` applies `infra/supabase/migrations/*.sql` in name order, each once, each in a single
transaction, recording `name + sha256` in `public.schema_migrations`. A file that changed after it was
applied stops the run — add a new numbered file instead of editing an applied one. It runs as the
`migrate` service on every `up`; to run it by hand:

```bash
docker compose -f infra/docker-compose.prod.yml run --rm migrate
# or from a laptop through an SSH tunnel to Postgres:
DATABASE_URL=postgresql://forefi:…@localhost:5432/forefi sh infra/migrate.sh infra/supabase/migrations
```

Backups: `docker compose … exec postgres pg_dump -U forefi -Fc forefi > forefi-$(date +%F).dump`
(nightly cron to a Hetzner Storage Box), or Coolify's scheduled database backups.

## 6. After deploy

- `curl https://api.forefi.app/health` → `"ok": true`, `executor.oneTapRealMoney: false`.
- Run the smoke tests against a **staging** executor first (scripts/smoke/README.md); one-tap with real
  money is enabled (`ONE_TAP_REAL_MONEY=true`, restart api + executor) only after all four pass.
- Logs: `docker compose … logs -f executor` (json-file, rotated 5 × 20 MB per service).

## Verified locally (2026-12-07)

- `docker build` succeeded for **all eight images**: api (317 MB), executor (739 MB), indexer / keepers /
  positions (~517 MB), router (142 MB), admin (2.7 GB — full filtered workspace install for `next build`;
  a `standalone` Next output would shrink it), web (122 MB, nginx).
- Each image was started against the dev Postgres/Redis and reported **healthy** (Docker HEALTHCHECK):
  executor `/internal/health` (`lastLoopAt`), indexer and keepers `/health` (DB, Redis, per-loop
  `lastLoopAt`), positions `/health`, api `/health` (DB, Redis, background loops), router TCP, admin 401
  without / 200 with Basic auth, web `/healthz` and SPA routes 200 with the phone frame on desktop.
- `infra/migrate.sh` applied all migrations to an empty database and was a no-op on the second run.
- `docker compose -f infra/docker-compose.prod.yml config` validates. The full stack was not brought up
  with compose end to end (images were run one by one).
