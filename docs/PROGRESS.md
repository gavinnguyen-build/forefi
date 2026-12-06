# PROGRESS

Cập nhật: 2026-12-07 (đang thi công). Hạn nộp: Thứ Ba 8/12/2026 16:00 ET.

## Xong
- **Bước 1 — Xác minh docs**: `docs/venues/{pm_amm,jupiter,dflow,world,privy,deposit}.md` + fixture response thật trong `packages/venues/fixtures/`. Các điểm SPEC sai đã ghi ở `SPEC.md §19`.
- **Bước 2 — Khung**: pnpm workspace, `infra/docker-compose.yml` (Postgres+pgvector :5442, Redis :6389), migration `infra/supabase/migrations/0001_init.sql`, `packages/shared-types` (money, `VenueAdapter`, hợp đồng API), `packages/proto/router.proto`, `docs/ARCHITECTURE.md`, CI (`.github/workflows/ci.yml`).
- **Router (Rust gRPC)** `services/router`: PickVenue / WalkDepth, 41 test, clippy + fmt sạch.
- **Mobile — nền**: Expo SDK 58 + expo-router, design tokens/kit/icon lấy đúng từ canvas (`apps/mobile/src/ui`), API client, auth (dev + Privy), realtime.

## Đang làm (song song)
- Adapter `jupiter`, `world`, `pm_amm` (`packages/venues`)
- `services/executor` (state machine, signer, routing)
- `apps/api` (FastAPI)
- `services/{indexer,keepers,positions}`
- 36 màn mobile theo `design/*.dc.html`
- `apps/admin`

## Chặn bởi bên ngoài (cần người)
| Việc | Vì sao |
|---|---|
| Tạo app Privy → `PRIVY_APP_ID/SECRET`, client id, key quorum (signer) + policy | Đăng nhập thật và ký 1 chạm. Chưa có thì app chạy bằng dev sign-in |
| Xin `WORLD_API_KEY` (Google Form, 2–5 ngày) | Mọi call World đều cần key → venue `world` đang tắt |
| `RELAY_API_KEY` | Nạp crypto đa chain (deposit address) |
| RPC key Helius/OrbitFlare | RPC public bị giới hạn |
| Ví dev có SOL + USDC (mainnet, số nhỏ) | Chạy thử mua/bán thật trên Jupiter |

## Rủi ro
- DFlow đã ngừng Kalshi → không còn nguồn Kalshi trade được trên Solana; coverage chỉ tính Polymarket (qua Jupiter) + pm-AMM (+ World khi có key).
- Jupiter trả JupUSD, phí thực 2–5% → báo giá all-in phải lấy từ API từng lệnh.
- pm-AMM chưa audit; bounty yêu cầu URL deploy trên devnet.
