# PROGRESS

Cập nhật: 2026-12-07 (sau vòng rà soát). Hạn nộp: Thứ Ba 8/12/2026 16:00 ET.

## Xong (đã chạy và kiểm)
| Khối | Trạng thái | Kiểm bằng |
|---|---|---|
| Xác minh docs (SPEC §18) | `docs/venues/*.md` + fixture thật; SPEC sai ghi ở `SPEC.md §19` | đọc docs thật, gọi API thật |
| Khung monorepo, schema, hợp đồng API, proto, CI | xong | typecheck sạch toàn workspace |
| `services/router` (Rust gRPC) | PickVenue, WalkDepth | 41 test, clippy, fmt |
| `packages/venues` — `jupiter` | đọc dữ liệu, báo giá chạy thật | 59 unit + 9 live |
| `packages/venues` — `pm_amm` | math bigint khớp chương trình on-chain; create/buy/sell mô phỏng trên devnet | 52 unit + 7 live (1 skip) |
| `packages/venues` — `world` | viết theo OpenAPI, **chưa chạm API** (thiếu key) | 25 unit |
| `services/executor` | state machine, signer, routing, withdraw, crew | 65 test (mock venue + Postgres thật) |
| `apps/api` (FastAPI) | mọi route trong `api.ts` | 44 test, ruff, mypy |
| `services/{indexer,keepers,positions}` | xong | 54 test; indexer chạy thật: 1.398 event / 25.406 market |
| `apps/admin` | matches, disputes, coverage, orders | 32 test, `next build` |
| `apps/mobile` | 36 màn theo `design/`, chạy trên web với dữ liệu thật | typecheck; chụp màn hình từng route |

Đã chạy ghép: Postgres + Redis + router + executor + API + app web. Luồng quote thật (API → executor → Jupiter orderbook) trả kết quả; lỗi "Minimum is $5", "No wallet yet" hiển thị đúng.

## Chưa chạy thật được (thiếu key / tiền)
| Việc | Cần |
|---|---|
| Đăng nhập Privy, ký 1 chạm, ký trên máy, nạp thẻ/Apple Pay | app Privy: `PRIVY_APP_ID/SECRET`, client id, key quorum + policy |
| Mua / bán / claim thật trên Jupiter | ví có USDC + SOL (mainnet, số nhỏ) + signer |
| Tạo kèo / trade / resolve thật trên pm-AMM devnet | ví devnet có SOL (airdrop RPC trả 410; faucet của PREDICT chỉ cho mUSDC) |
| World | `WORLD_API_KEY` (form, 2–5 ngày) |
| Nạp crypto đa chain | `RELAY_API_KEY` |
| Matcher gộp kèo (LLM) | `LITELLM_URL/KEY` — chưa có thì không gộp gì (đúng quy tắc 7) |

## Vòng rà soát (xong)
- **Bảo mật đường ký** — `docs/SECURITY_REVIEW.md`. Mọi chữ ký backend đi qua một điểm (`services/executor/src/signer/guard.ts`): kiểm program allowlist rồi **mô phỏng giao dịch và so số dư ví trước/sau** theo loại lệnh (mua không được tiêu quá số tiền đã chấp nhận, bán/claim không được làm giảm tiền, v.v.). Hạn mức và quyền 1 chạm kiểm lại ngay trước khi ký. Executor 89 test.
- **Đối chiếu thiết kế** — 35 màn soát từng phần tử với `design/*.dc.html`; các chỗ lệch đã sửa.
- **Ví lớn** — lấy từ leaderboard Jupiter qua adapter: 30 ví, thống kê theo tuần/tháng/toàn thời gian, bài trade thật.
- **Kèo thể thao** — moneyline là event chính; kèo chấp/tài xỉu tách thành event riêng ("… · Spread").
- **Coverage** — snapshot thật: 109.036 market Jupiter (Polymarket) + ~1.280 kèo pm-AMM devnet.

Test hiện tại: TS 329 (venues 146, executor 89, indexer 31, keepers 22, positions 9, admin 32) · Python 47 · Rust 41 · typecheck sạch toàn repo.

## Phải làm trước khi bật 1 chạm với tiền thật
- Thử một lệnh mua, bán, claim thật trên mỗi venue: bộ kiểm mô phỏng dùng dung sai 0 nên cần xác nhận giao dịch thật của sàn không bị từ chối nhầm.
- Tạo policy Privy theo đề xuất trong `docs/SECURITY_REVIEW.md` và kiểm hành vi ký phía server của Privy.

## Rủi ro / ghi chú
- DFlow đã gỡ Kalshi → không viết adapter (SPEC §19.1). Jupiter thực tế chỉ còn Polymarket.
- Jupiter trả JupUSD; phí thực 2–5%; lệnh tối thiểu $5. Báo giá khi chưa có ví là tham khảo (chưa gồm phí).
- Refund: adapter không có cancel → lệnh hỏng trước khi lên chain thì FAILED, không có giao dịch hoàn tiền riêng.
- Bond / dispute pm-AMM là off-chain (SPEC §0.3); chưa có cơ chế phạt bond.
- Ảnh bìa kèo và ảnh bằng chứng: chưa có chỗ tải ảnh lên.
- Rút tiền về thẻ: chưa có off-ramp → dòng đó tắt ("Coming soon").
- Phát hành store để sau (SPEC §0.5); Privy native cần dev build (`npx expo run:ios`).
