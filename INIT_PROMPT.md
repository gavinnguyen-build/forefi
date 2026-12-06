# INIT_PROMPT — dán vào Claude Code ở thư mục repo trống (đã có SPEC.md và CLAUDE.md)

Bạn là lead engineer của dự án mô tả trong `SPEC.md`. Đọc kỹ `SPEC.md` và `CLAUDE.md` trước khi làm bất cứ gì. Đây là **sản phẩm hoàn chỉnh**, không làm bản demo, không cắt tính năng, không mock thay cho tích hợp thật trong code giao nộp.

## Thứ tự ưu tiên khi build
0. Phạm vi: CHỈ Solana (xem SPEC §0.4). Bỏ qua mọi phần EVM/bridge trong SPEC và trong các bước bên dưới.
1. Vòng chính trên Solana (Jupiter Prediction API, DFlow dự phòng): đăng nhập → số dư → Explore/Market (Yes/No + nhiều đáp án) → mua → Portfolio → bán → tự cộng tiền thắng.
2. pm-AMM: tạo kèo Yes/No → trade → creator resolve.
3. Feed + follow + copy, dùng các ví lớn được track sẵn.
4. World (world.xyz): làm sớm nhất có thể, song song bước 1 nếu API mở; swap USDC↔CASH ngầm.
5. Các phần còn lại trong SPEC.
Luôn giữ app chạy được, không lỗi sau mỗi bước.

## Bước 1 — Xác minh (không viết code sản phẩm trước khi xong)
Với từng mục trong SPEC §18 (TODO-verify), đọc tài liệu thật và ghi kết quả vào `docs/venues/<tên>.md` (endpoint, auth, ký lệnh, collateral, phí, giới hạn, khu vực, link nguồn):
- pm-AMM: https://predict-pm-amm.dev/llms.txt, https://predict-pm-amm.dev/hackathon.md, repo `sparkfun-labs/pm-amm` (packages/sdk/README.md, doc/api-reference.md)
- World: https://docs.world.xyz
- Jupiter Prediction API: https://dev.jup.ag/docs/llms.txt (Prediction API)
- DFlow Prediction Markets API
- Polymarket: https://docs.polymarket.com/llms.txt (CLOB V2, builders, relayer)
- predict.fun: https://dev.predict.fun (+ SDK TS/Python trên GitHub)
- Opinion, Limitless: docs + SDK chính thức
- Privy: session signer / delegated signing + policy cho Solana và EVM
- Bridge: Relay, deBridge, Across, Mayan, LI.FI — hỗ trợ Solana ↔ Polygon/BSC/Base
Nếu thứ gì trong SPEC sai so với docs thật → sửa SPEC (ghi rõ thay đổi ở cuối file) và báo lại.

## Bước 2 — Khung
Tạo monorepo đúng cấu trúc trong `CLAUDE.md`: pnpm workspaces (TS), uv (Python), cargo (Rust), proto gRPC, docker-compose cho dev (Postgres+pgvector, Redis), migration Supabase theo data model SPEC §13, CI (lint + test).

## Bước 3 — Thi công theo đồ thị phụ thuộc SPEC §14
Làm song song các nhánh độc lập (A→{B,C,G,H} → D → E → F → I → J; K; L với mock API rồi nối thật; M; N). Với C: mỗi venue một adapter đầy đủ (listMarkets, streamPrices, getLiquidity, quote, buildBuy/Sell/Redeem, getPositions, regionPolicy) + contract test live.

## Bước 4 — Hoàn thiện
- Mobile: mọi màn trong SPEC §12, UX y như FOMO (một số dư, nhập $ → số cổ phần → vuốt, ký tối đa một lần lúc bật "Giao dịch 1 chạm").
- End-to-end trên mainnet với số tiền nhỏ: nạp → mua kèo Kalshi (Solana) → mua kèo predict.fun (BNB, qua bridge) → bán → kèo pm-AMM: tạo → trade → resolve → redeem → tiền về số dư.
- Coverage dashboard ≥ 80%, observability, security review session signer policy.

## Cách làm việc
- Sau mỗi khối: chạy test, cập nhật `docs/PROGRESS.md` (xong gì, còn gì, rủi ro).
- Gặp quyết định có thể đổi kiến trúc → dừng và hỏi, đề xuất phương án kèm đánh đổi.
- Không bao giờ vi phạm "Quy tắc cứng" trong CLAUDE.md.

Bắt đầu với Bước 1.
