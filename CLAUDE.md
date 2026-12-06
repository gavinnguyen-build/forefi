# CLAUDE.md — quy tắc làm việc cho repo này

Dự án: **Forefi**. Đọc `SPEC.md` trước mọi việc; **§0 ghi đè các mục khác**. Phạm vi hiện tại: **chỉ Solana** (World, Jupiter, DFlow, pm-AMM) — không viết code giao dịch EVM; ngoại lệ duy nhất: nạp tiền đa chain về USDC Solana qua deposit provider. SPEC là nguồn sự thật; nếu code mâu thuẫn với SPEC thì dừng lại và hỏi.

## Sản phẩm trong một câu
App mobile kiểu FOMO cho prediction market: một số dư USD, nhập $ → thấy số cổ phần → vuốt; app tự route giữa mọi venue trên mọi chain; lớp social chạy trên pm-AMM của PREDICT (Solana).

## Monorepo
```
apps/
  mobile/          Expo / React Native (TS)
  api/             FastAPI (Python 3.12) — gateway, social, matcher
  admin/           Next.js — duyệt match, dispute, coverage
services/
  router/          Rust (gRPC) — depth walk, split optimizer
  executor/        TS — order state machine, ký qua Privy session signer
  indexer/         TS — một worker / venue
  bridge/          TS — BridgeProvider đa nguồn
  keepers/         TS — sweeper, redeem, pm-amm accrue, resolver
  positions/       TS — Helius webhooks + EVM indexers
packages/
  venues/          TS — mỗi venue một adapter, cùng interface VenueAdapter
  shared-types/    TS + JSON schema sinh sang Python/Rust
  proto/           gRPC definitions
infra/             Coolify, docker-compose, Supabase migrations
```

## Quy tắc cứng
1. **Không bao giờ** lưu, log hay truyền private key/seed của user. Backend chỉ ký qua Privy session signer trong policy đã cấp.
2. **Không** có code path nào chuyển tiền của user tới địa chỉ ngoài allowlist mà không có chữ ký trên thiết bị.
3. Mọi venue đi qua `VenueAdapter`; mọi bridge đi qua `BridgeProvider`. Không gọi SDK venue/bridge trực tiếp từ nơi khác.
4. Đặt tên: `pm_amm` = PREDICT pm-AMM (Solana). `predictfun` = predict.fun (BNB). Không viết tắt `predict`.
5. Tiền dùng số nguyên theo decimals của token (bigint / u128 / Decimal). Không dùng float cho tiền.
6. Executor phải idempotent và resume được sau crash; mọi chuyển trạng thái ghi DB trước khi gửi tx.
7. Không gộp hai market vào một `market_group` để route nếu luật resolve chưa được xác minh tương đương.
8. Mục **TODO-verify** trong SPEC §18: đọc docs thật (llms.txt, API reference, repo) trước khi viết adapter. Không đoán endpoint. Ghi kết quả vào `docs/venues/<venue>.md`.
9. Mỗi lệnh chỉ đi một venue; bán/thắng tự cộng vào số dư, không có bước claim.
10. UI theo đúng canvas Forefi (màu, font, chữ). UI không bao giờ hiển thị chữ chain/bridge/gas/token kỹ thuật ở màn chính; chỉ trong "Nâng cao".

## Chất lượng
- Test: unit cho math (router, pm-AMM, phí); contract test cho từng adapter chạy với API thật (đánh dấu `@live`, chạy hằng ngày); integration test executor với mock venue.
- Mỗi adapter có fixture ghi lại response thật.
- Lint/format: ruff + mypy (Python), eslint + tsc strict (TS), clippy (Rust).
- Commit nhỏ, message rõ; không commit secret (.env, key).

## Stack & hạ tầng
Supabase (Postgres + pgvector), Redis, Hetzner + Coolify, Cloudflare Tunnel, LiteLLM cho LLM, Helius/OrbitFlare RPC. Ghi credit OrbitFlare/Helius trong submission nếu dùng.
