# PROGRESS

Cập nhật: 2026-12-07 (sau Prompt 1). Hạn nộp: Thứ Ba 8/12/2026 16:00 ET.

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

## Prompt 1 (xong, chưa chạy tiền thật)
| Khối | Đã làm | Kiểm |
|---|---|---|
| Bỏ DFlow/Kalshi | xoá adapter/fixture/venue `dflow`; indexer không bao giờ gọi `provider=kalshi` và lọc bỏ nếu có | migration 0003; test API khẳng định không còn chữ DFlow/Kalshi |
| Jupiter | báo giá all-in (trừ `estimatedTotalFeeUsd`; chưa có ví thì ước 5%, ghi "estimated"); `depositMint`=USDC; min $5 / Forecast max $1.000; lỗi khu vực → "Not open in your region"; bộ giới hạn 1 RPS (`JUP_RPS`), lane hot/new/rounds, coverage ghi theo từng phần | venues 172, executor 124, indexer 43 |
| Jupiter Forecast | adapter + indexer (vòng 5/15 phút, UP/DOWN, tự trả thưởng); thẻ vòng trên Feed Live và Explore "Quick rounds" | fixture thật; **chưa có vòng nào đang mở trên Jupiter** nên chưa mua/bán thật |
| pm-AMM | mainnet; khoá Forefi làm authority mọi kèo (user vẫn bỏ tiền seed); resolver keeper: Pyth / đề xuất + dispute 24h / quá hạn → huỷ; `pnpm seed:featured --dry-run` (7 kèo tự viết); Crew chỉ hiện kèo Forefi | keepers 43; dry-run đọc mainnet; `docs/DECISIONS.md` |
| Sửa từ review | win rate "New" dưới 10 kèo; coverage = số kèo theo nguồn; onboarding có Skip, back đi lùi; phí creator trên profile + Review | API 48, admin 33, chụp màn hình |
| Guard | dung sai phí theo venue/loại lệnh (`signer/fees.ts`), người nhận lạ vẫn bị chặn; `ONE_TAP_REAL_MONEY` mặc định tắt | executor 124 |
| Smoke + deploy | `scripts/smoke/` (4 bước, `--dry-run`, cần `--yes`); Dockerfile mọi service, `infra/docker-compose.prod.yml`, `docs/DEPLOY.md`, health endpoint; web export trong khung 390×844 | 8 image build + healthy; smoke bước 1 dry-run qua guard với giao dịch Jupiter thật |

Câu hỏi đang chờ chủ dự án: xem báo cáo cuối Prompt 1 (huỷ kèo pm-AMM không phải hoàn tiền; phí creator về ví Forefi).

## Prompt 2 (xong)
| Khối | Đã làm | Kiểm |
|---|---|---|
| World | adapter `WORLD_MODE=live\|mock` theo docs (11 mục `TODO(world-live)`), mock server `services/world-mock` (48 kèo tự viết), nhãn "Demo", không tính vào coverage/traction | venues 191, world-mock 11 |
| Kèo crew chỉ chốt bằng dữ liệu | Pyth / Open-Meteo / FRED / API-Sports; keeper tự chốt + lưu bằng chứng | keepers 72, API 62 |
| Rút phí creator | ví Forefi giữ phí, creator bấm rút | executor 157 |
| Repo | README tiếng Anh, MIT, CONTRIBUTING, CI (TS/Python/Rust + gitleaks), `docs/SUBMISSION.md` | gitleaks toàn lịch sử: không có secret |

Đang chờ chủ dự án: (1) nguồn dữ liệu kinh tế/thời tiết/thể thao (điều khoản FRED cấm cờ bạc; Open-Meteo và API-Sports cần gói trả phí); (2) tên repo + public để push; (3) bounty pm-AMM yêu cầu URL deploy trên devnet.

## Demo quay phim (xong)
| Khối | Đã làm | Kiểm |
|---|---|---|
| `pnpm demo:seed` | reset DB local (:5442, từ chối nơi khác / production), migrations, giữ Polymarket (`--keep-markets`), 30 sharps thật từ `infra/demo/sharps.json`, Tun + 3 bạn demo, 2 kèo crew demo, World mock | chạy ~25 s |
| `pnpm demo:run` | cả stack với `DEMO_MODE=1`, `DEMO_TIME_SCALE=60`, `WORLD_MODE=mock`; tự khởi động lại service bị rớt | chạy thật |
| Demo path | executor `demo.ts` (kèo demo khớp trong DB, không giao dịch, không chữ ký; số dư demo), keepers `demo.ts` (kèo crew demo settle theo đồng hồ tăng tốc); từ chối khi production | executor 157, keepers 72, API 62 |
| `pnpm demo:record` | Playwright 390×844 → `docs/media/demo-raw.webm` + ảnh từng cảnh | xem `docs/DEMO_SCRIPT.md` (live vs demo từng cảnh) |

## Chưa chạy thật được (thiếu key / tiền)
| Việc | Cần |
|---|---|
| Đăng nhập Privy, ký 1 chạm, ký trên máy, nạp thẻ/Apple Pay | app Privy: `PRIVY_APP_ID/SECRET`, client id, key quorum + policy |
| Mua / bán / claim thật trên Jupiter | ví có USDC + SOL (mainnet, số nhỏ) + signer |
| Tạo kèo / trade / resolve thật trên pm-AMM mainnet | `PM_AMM_RESOLVER_KEY` (ví có SOL), `SEED_WALLET_KEY` (USDC + SOL), `PYTH_API_KEY`, RPC mainnet |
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
- Kalshi đóng trên Solana; không dùng dữ liệu Kalshi (SPEC §0.12). Nguồn: Polymarket + Forecast (Jupiter), Crew (pm-AMM), World sau.
- Jupiter trả JupUSD; phí thực 2–5%; lệnh tối thiểu $5. Báo giá khi chưa có ví là tham khảo (chưa gồm phí).
- Refund: adapter không có cancel → lệnh hỏng trước khi lên chain thì FAILED, không có giao dịch hoàn tiền riêng.
- Bond / dispute pm-AMM là off-chain (SPEC §0.3); chưa có cơ chế phạt bond.
- Ảnh bìa kèo và ảnh bằng chứng: chưa có chỗ tải ảnh lên.
- Rút tiền về thẻ: chưa có off-ramp → dòng đó tắt ("Coming soon").
- Phát hành store để sau (SPEC §0.5); Privy native cần dev build (`npx expo run:ios`).
