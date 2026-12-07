# SPEC — Chain-abstracted Social Prediction Market (mobile)

> Working name: **Forefi**
> Ngày: 2026-12-06 · Hackathon: Solana Perps & Prediction Markets (Main track + bounty "Best use of the pm-AMM by PREDICT")
> Trạng thái: sản phẩm hoàn chỉnh — không chia phase. Mục "Thứ tự thi công" (§14) chỉ là thứ tự phụ thuộc kỹ thuật, không phải cắt scope.

---

## 0. Quyết định đã chốt (2026-12-07) — ghi đè mọi mục bên dưới nếu mâu thuẫn
1. **Tên: Forefi.** Mascot: cáo **Fi** (một mắt mở, một mắt nháy). Màu Solana: tím `#9945FF`, xanh `#14F195` (YES), hồng `#FF4D8D` (NO), nền `#0C0A14`. Font Fredoka + Inter. UI theo canvas "Forefi — Mascot & UI/UX" (36 màn): ít chữ, không lộ chain/bridge/gas, tiếng Anh.
2. **Hackathon:** Solana Perps & Prediction Markets, hạn nộp **Thứ Ba 8/12/2026 16:00 ET** (= 04:00 Thứ Tư 9/12 giờ VN). Main track chấm 4 điểm: user/vấn đề thật · demo chạy trọn vòng · lý do ở Solana · chất lượng thực thi. Bounty pm-AMM chấm nặng traction on-chain, cần repo công khai + demo ngắn.
3. **pm-AMM bắt buộc có** (tạo kèo, trade, resolve). Phần dispute/oracle/LP nâng cao làm sau.
4. **Chỉ Solana.** Bỏ toàn bộ EVM: không predict.fun, Opinion, Limitless, Polymarket-direct; không ví EVM, không bridge, không Sweeper cross-chain, không `BridgeProvider`. Venue: **World (ưu tiên tích hợp sớm)** · **Jupiter Prediction API** (Polymarket + Jupiter Forecast) · **pm-AMM** (mainnet). Mọi mục bên dưới nhắc tới EVM/bridge (§3 các dòng BNB/Base/Polygon, §6, phần cross-chain của §5, §7, §8, §13, §14, §17, §18) coi như **ngoài phạm vi**, để dành cho bản sau.
   - **World:** settle bằng CASH → app tự swap USDC↔CASH (Jupiter) trong cùng giao dịch mua/bán; user chỉ thấy `$`. Việc đầu tiên: đọc `docs.world.xyz`, xác nhận program ID, quyền truy cập API/SDK, phí builder; nếu cần xin quyền thì liên hệ World qua kênh hackathon ngay.
   - Ví: chỉ một ví Solana embedded + quyền ký một lần có hạn mức.
   - **Nạp tiền vẫn đa chain:** user nạp bất kỳ token nào từ bất kỳ chain nào (cùng với thẻ/Apple Pay). Một deposit provider (ứng viên: Unifold, Relay, deBridge) tự đổi và chuyển về **USDC trên Solana**. Đây là luồng một chiều chỉ để nạp; kèo và lệnh vẫn chỉ ở Solana. Rút tiền: USDC trên Solana.
5. **Phát hành (App Store/Play) để sau.** Trước mắt chỉ cần app chạy được, không lỗi.
6. **Loại kèo:** Yes/No **và** nhiều đáp án (event gồm nhiều outcome, mỗi outcome có Yes/No) — theo chuẩn Polymarket. Data model: `events` 1—n `markets`.
7. **Tiền của user (thân thiện với người không biết crypto):**
   - Một số dư `$`. Bán hoặc thắng kèo → tiền **tự cộng vào số dư**, không có bước "claim", không chọn sàn.
   - **Mỗi lệnh chỉ đi một venue** có giá all-in tốt nhất (không chia lệnh). Vị thế ghi nhớ venue; bán luôn về đúng venue đó, user không thấy.
8. **Feed ngày đầu:** indexer **track các ví lớn công khai** trên các venue và hiển thị như "sharp" (nhãn "Tracked wallet") để follow/copy được ngay; user thật thêm dần.
9. **Copy-trade đơn giản:** copy = mua cùng chiều với ví gốc, số tiền do user đặt, theo giá hiện tại. Rủi ro user tự quyết; UI chỉ một dòng: "You copy at the live price. It can differ from <name>'s."
10. **Thị trường: global.** Không thiết kế riêng cho Việt Nam. Vẫn giữ `regionPolicy()` ở adapter để chặn theo luật của từng venue.
11. **Chất lượng:** MVP dùng được, không lỗi. Bảo vệ người chơi (hạn mức nạp, tự khoá) tính sau; chỉ cần 18+ ở màn đăng nhập.
12. **Cập nhật 2026-12-07 (Prompt 1):**
   - **Kalshi đã đóng trên Solana**, DFlow không còn sản phẩm prediction market. **Không dùng dữ liệu Kalshi dưới bất kỳ hình thức nào** (index, hiển thị, chốt kèo) — điều khoản dữ liệu của Kalshi cấm. Không có adapter DFlow; code/fixture Kalshi đã xoá.
   - **Jupiter Prediction API** (`https://api.jup.ag/prediction/v1`, header `x-api-key`): provider `polymarket` (mặc định) và `bisonfi` = **Jupiter Forecast** (vòng lên/xuống 5 và 15 phút, BTC 24/7, SPCX theo giờ sàn Mỹ; 5–1.000 USDC; tự trả thưởng). `depositMint` luôn gửi **USDC**. Báo giá trừ `estimatedTotalFeeUsd`. Lệnh tối thiểu $5. Một số khu vực bị từ chối → "Not open in your region". Free 1 RPS, keyless 0.5 RPS.
   - **pm-AMM chạy mainnet** (bounty chấm traction on-chain thật), loại kèo có đường huỷ/hoàn tiền (xem `docs/DECISIONS.md`); keeper giữ khoá resolver chốt theo Pyth hoặc nguồn công khai + dispute 24h; quá hạn không ai chốt → huỷ/hoàn tiền. Mục Crew chỉ hiện kèo tạo qua Forefi.
   - **1 chạm với tiền thật tắt mặc định** (`ONE_TAP_REAL_MONEY`) cho tới khi smoke test tiền thật (`scripts/smoke/`) qua hết.

---

## 1. Tầm nhìn
**Xoá ranh giới giữa mọi kèo prediction market trên mọi chain.**
User nạp tiền một lần, thấy **một số dư bằng $**, gõ số tiền, thấy mình nhận được bao nhiêu cổ phần, vuốt một cái là xong. User không bao giờ thấy chữ "chain", "bridge", "gas", "ký giao dịch". App tự tìm giá tốt nhất giữa mọi venue — giống cách FOMO làm với token.

Trên nền đó là một **mạng xã hội kiểu FOMO**: thấy bạn bè/sharp đang vào kèo gì, copy một chạm, tự tạo kèo (trên pm-AMM của PREDICT) và kiếm phí creator.

## 2. Nguyên tắc sản phẩm (không thương lượng)
1. **Một số dư.** Hiển thị bằng USD. Không hiển thị token, chain, collateral.
2. **Ký tối đa một lần** — khi bật "Giao dịch 1 chạm" lúc onboarding. Sau đó mọi trade/bán/redeem/bridge chạy ngầm.
3. **Nhập $ → thấy số cổ phần → vuốt.** Báo giá là giá *all-in* (phí venue + bridge + swap + gas + phí app).
4. **App tự tối ưu giá**: route mỗi lệnh về một venue có giá tốt nhất.
5. **Non-custodial**: tiền nằm trong ví của chính user; app chỉ ký trong phạm vi policy user đã cấp; user thu hồi được bất cứ lúc nào.
6. **Phủ ≥ 80% kèo đang có ngoài thị trường**, đo công khai.
7. **pm-AMM là lõi của lớp social**: mọi kèo do user tạo đều là market pm-AMM.

## 3. Venues
Mọi venue đều **trade được** (mua, bán, redeem) — không có venue chỉ hiển thị.

| Venue | Chain | Collateral | Đường vào | Ghi chú |
|---|---|---|---|---|
| **Polymarket** | Solana (qua Jupiter) + Polygon (direct) | USDC / collateral Polygon của Polymarket | Jupiter Prediction API; CLOB V2 + builder code + relayer gasless | Direct để phủ phần Jupiter thiếu + lấy builder fee |
| **Jupiter Forecast** | Solana | USDC | Jupiter Prediction API, `provider=bisonfi` | Vòng lên/xuống 5/15 phút (BTC, SPCX). Khớp ngay trong `/execute`, tự trả thưởng |
| **World (world.xyz)** | Solana | **CASH** | Order/Metadata API + TS SDK (`docs.world.xyz`) | Resolve bằng Chainlink. **Giám khảo main track** |
| **predict.fun** | BNB | **USDT BSC (18 decimals)** — TODO-verify (nguồn khác ghi USDC) | REST + WS + TS/Python SDK, API key tự tạo ở `developers.predict.fun`, EIP-712, Predict Account (Kernel smart wallet) | Cùng thiết kế CTF với Polymarket v1 → tái dùng adapter CTF. Collateral có yield Venus |
| **Opinion** | BNB | TODO-verify | Open API + CLOB SDK | |
| **Limitless** | Base | USDC | `limitless-sdk` / API | |
| **pm-AMM (PREDICT)** | Solana | USDC | `@pm-amm/sdk` (34 instruction), program `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` (cùng ID devnet/mainnet), repo `sparkfun-labs/pm-amm`, builder kit `predict-pm-amm.dev/hackathon.md`, `predict-pm-amm.dev/llms.txt` | Kèo social. Phí 2% phía USDC (50% protocol / 50% creator), YES↔NO swap free. Resolve bằng authority. Chưa audit, upgrade authority 1 key |

> ⚠️ Đặt tên rõ trong code: `predictfun` (BNB) ≠ `pm_amm` (PREDICT, Solana).

**Adapter interface** (mọi venue implement giống nhau):
```ts
interface VenueAdapter {
  id: VenueId; chain: ChainId; collateral: TokenRef;
  listMarkets(cursor?): AsyncIterable<NormalizedMarket>;
  streamPrices(marketIds): AsyncIterable<PriceUpdate>;
  getLiquidity(marketId, outcome, side): Liquidity;      // orderbook depth | AMM curve | RFQ
  quote(req: QuoteRequest): VenueQuote;                   // all-in, ở collateral của venue
  buildBuy(q: VenueQuote, wallet): UnsignedTx[] | SignedOrderIntent;
  buildSell(...); buildRedeem(...);
  getPositions(wallet): Position[];
  regionPolicy(): RegionRule[];
}
```

## 4. Ví và ủy quyền — "ký một lần"
- **Privy** embedded wallets: mỗi user có **ví Solana + ví EVM** tạo khi đăng nhập (Apple/Google/email). User không thấy địa chỉ trừ khi mở "Nâng cao".
- **Session signer có policy** (TODO-verify tên tính năng & khả năng policy hiện tại của Privy cho cả Solana và EVM): lúc onboarding user bấm **"Bật giao dịch 1 chạm"** = ký **một lần** để cấp cho backend quyền ký trong phạm vi:
  - Chỉ gọi **allowlist**: program/contract của các venue, bridge/intent, swap, USDC/CASH/USDT approve tới đúng spender.
  - **Hạn mức**: mỗi lệnh ≤ X$, mỗi ngày ≤ Y$ (user chỉnh được).
  - **Thời hạn** (ví dụ 30 ngày, tự gia hạn bằng 1 lần ký).
  - **Không bao giờ** cho phép chuyển tiền ra địa chỉ ngoài. Rút tiền luôn cần user ký trên thiết bị.
  - Thu hồi một chạm trong Settings.
- Lệnh vượt policy → app tự bật màn hình ký trên thiết bị (fallback), không lỗi.
- Gas: sponsor trên mọi chain (Solana fee payer của app; EVM paymaster / relayer gasless của venue). Chi phí gas gộp vào giá all-in.

## 5. Số dư hợp nhất (Unified Balance)
- **Nhà = USDC trên Solana** trong ví Solana của user. Đây là "Số dư" hiển thị.
- Tiền nằm trên chain khác (đang chờ trade, tiền bán kèo, tiền thắng) được **tự gom về nhà** bởi Sweeper.
- Số dư hiển thị = USDC Solana + tiền đang trên đường về (đánh dấu "đang xử lý") + giá trị vị thế mở (tab riêng).
- **Nạp tiền**: thẻ/Apple Pay (onramp) · bất kỳ token/chain nào (deposit infra — ứng viên: Unifold; hoặc intent bridge) → luôn về USDC Solana.
- **Rút tiền**: về ví ngoài (cần user ký) hoặc offramp.

## 6. Chain abstraction — Bridge & Swap
- **Intent bridge** đứng sau một interface `BridgeProvider` (thay được nhà cung cấp — bài học OneBalance đã ngừng API tháng 5/2026). Ứng viên: Relay, deBridge, Across, Mayan, LI.FI. Router chọn provider theo phí + thời gian + độ tin cậy, có fallback.
- **Collateral swap** nằm trong cùng intent khi có thể: USDC(Sol) → USDT(BSC) cho predict.fun; USDC → CASH cho World (Jupiter swap); v.v.
- **Universal accounts** (Particle) là phương án thay thế để đánh giá — không phải phụ thuộc bắt buộc.
- **Inventory buffer (tuỳ chọn, cấu hình được)**: giữ sẵn một ít collateral trên ví EVM của user sau lần trade đầu để lệnh tiếp theo khỏi chờ bridge; Sweeper thu về khi nhàn rỗi quá N giờ.

## 7. Smart Order Router (SOR)
Đầu vào: `market_group`, outcome, side (buy/sell), số tiền USD (hoặc số cổ phần).
1. **Ứng viên**: mọi venue có market thuộc group đó, đã qua gate khu vực.
2. **Mô hình khớp lệnh từng venue**:
   - CLOB (Polymarket, predict.fun, Opinion, Limitless): đi qua độ sâu orderbook.
   - AMM (pm-AMM): tính theo invariant pm-AMM (L_eff theo √(1−t/T)) — dùng math từ SDK.
   - RFQ/API (Jupiter, DFlow, World): lấy quote trực tiếp.
3. **Chi phí cross-chain**: phí bridge + swap + gas + **phạt độ trễ** (biến động giá kỳ vọng trong thời gian bridge; kèo live phạt nặng hơn).
4. **Tối ưu**: chọn **một venue** cho số cổ phần nhiều nhất (buy). Sell luôn về venue đang giữ vị thế. Không chia lệnh (xem §0.7).
5. **Ràng buộc**: chỉ gộp venue trong cùng `market_group` đã xác minh luật resolve tương đương (§9). Slippage tối đa user đặt (mặc định 2%).
6. Trả về: tổng cổ phần, giá trung bình, payout nếu thắng, breakdown (ẩn mặc định), thời gian dự kiến, quote TTL.

Phần tính toán nặng (depth walk, split optimizer) viết bằng **Rust worker** (gRPC).

## 8. Execution Engine
State machine cho mỗi lệnh (lưu DB, idempotent, resume được sau crash):
```
QUOTED → ACCEPTED → (FUNDING: bridge/swap nếu cần) → PLACING → FILLED | PARTIAL → RECONCILED
                                   ↘ FAILED → REFUNDING → REFUNDED (tiền về nhà)
```
- Re-quote nếu giá lệch quá slippage sau khi bridge xong; nếu vẫn tệ → huỷ và refund về nhà.
- Partial fill → phần dư về nhà.
- Bán: ngược lại (bán trên venue → sweep về nhà).
- **Redeem Keeper**: theo dõi resolution mọi venue → tự redeem → sweep về nhà → push notification "Bạn thắng $X".
- Mọi bước đều có tx hash lưu lại; màn "Chi tiết lệnh" (ẩn sau nút) cho user nâng cao.

## 9. Market Index & Matcher
- **Indexer** cho mọi venue: poll + stream → bảng `markets` chuẩn hoá (tiêu đề, outcomes, luật resolve, nguồn resolve, close time, giá, độ sâu, volume).
- **Matcher** gộp kèo trùng thành `market_group`:
  1. Lọc ứng viên: category + close time (±48h) + embedding cosine (pgvector).
  2. LLM đọc luật resolve hai bên → `same | different | unsure` + lý do + điểm.
  3. `same` điểm cao → gộp tự động; `unsure` → hàng chờ duyệt (admin UI).
  4. Hai kèo chỉ khác luật resolve **không bao giờ** được gộp để route.
- **Coverage**: `coverage_snapshots` theo venue — tỉ lệ kèo active đã index, theo số kèo và theo volume. Màn công khai trong app + dashboard nội bộ. Mục tiêu ≥ 80% tổng (thực tế nhắm ~100% với venue đã tích hợp).

## 10. Social — kiểu FOMO
- **Feed** (Following / For you): card hoạt động — avatar · "vừa mua YES $50 @ 62¢" · kèo · giá hiện tại · PnL của họ · nút **Copy** (1 chạm, cùng hướng, số tiền mặc định của mình). Card "kèo mới" do user tạo (pm-AMM). Card "kèo nóng" (biến động giá/volume).
- **Follow**, gợi ý sharp lúc onboarding, **leaderboard** (PnL, win rate, ROI — ngày/tuần/mùa).
- **Copy-trade tự động** (tuỳ chọn): theo một sharp với hạn mức $/lệnh, $/ngày — chạy trong policy session signer.
- **Comment** trên kèo và trên hoạt động; reaction.
- **Profile**: PnL, win rate, vị thế mở (công khai/ẩn), kèo đã tạo, phí creator đã kiếm, follower.
- **Thách đấu**: tạo kèo pm-AMM từ một câu hỏi và tag bạn bè.
- **Push notification**: người mình follow vào kèo; kèo mình giữ biến động mạnh; sắp đóng; đã resolve/thắng; ai đó copy mình.
- **Share**: link deep-link + ảnh card (PnL, vị thế) cho X/Telegram.

## 11. Kèo social trên pm-AMM
- **Tạo kèo**: câu hỏi · loại (binary / multi-outcome 2–32) · hạn · giá khởi điểm · số USDC seed · **nguồn resolve** (chọn: oracle giá Pyth/Switchboard/Chainlink · URL/nguồn công khai · thủ công có dispute) · bond của creator.
- Gọi `createMarket({ name, durationSecs, initialPriceBps, depositUsdc })` (và biến thể multi-outcome) → post lên feed.
- **Creator nhận 50% phí** (2% phía USDC). Hiển thị trên profile.
- **LP**: creator là LP đầu tiên; user khác thêm thanh khoản được. Keeper gọi `accrue` định kỳ (permissionless) để trả phần thanh khoản rút dần cho LP.
- **Resolve** (pm-AMM hiện chỉ có authority, chưa oracle/dispute):
  - App giữ resolution authority qua service **Resolver** có quy trình:
    - Kèo có oracle → tự resolve theo oracle (adapter Pyth/Switchboard/Chainlink — đóng góp ngược lại cho PREDICT).
    - Kèo thủ công → creator đề xuất kết quả + bằng chứng → **cửa sổ dispute 24h** (ai cũng report kèm bond) → nếu có tranh chấp: moderator quyết; bên sai mất bond.
  - Hạn mức seed/vị thế mỗi kèo (chưa audit).
- **Multi-outcome**: chuẩn hoá xác suất khi hiển thị (tổng chỉ bằng 1 lúc seed và resolve).

## 12. Màn hình
1. **Onboarding**: đăng nhập → tạo ví (ngầm) → **Bật giao dịch 1 chạm** (ký 1 lần, giải thích hạn mức) → nạp tiền → chọn chủ đề quan tâm → follow sharp gợi ý.
2. **Home/Feed**: Following / For you, card hoạt động, Copy.
3. **Explore**: Trending · Thể thao · Crypto · Chính trị · Kinh tế · Văn hoá · Kèo cộng đồng. Search toàn bộ index. Bộ lọc: sắp đóng, volume, biến động.
4. **Market detail**: câu hỏi, giá YES/NO (giá tốt nhất toàn thị trường), biểu đồ, luật resolve (theo venue thực sự khớp), ai đang giữ, comment, nút Mua YES/NO.
5. **Trade sheet**: bàn phím số $ lớn, nút nhanh ($5/$10/$25/$100/Max) → "Bạn nhận ≈ 161 cổ phần YES · Thắng nhận $161" → vuốt để mua → animation + haptic. Không có màn chọn venue.
6. **Bán**: từ vị thế → nhập % hoặc $ → thấy nhận về $ → vuốt.
7. **Create market** (pm-AMM).
8. **Portfolio**: vị thế mở (gộp mọi venue), PnL, lịch sử, trạng thái lệnh đang xử lý.
9. **Profile** (mình / người khác), **Leaderboard**.
10. **Wallet**: số dư, nạp, rút, lịch sử. "Nâng cao": địa chỉ ví từng chain, export key, thu hồi session signer, hạn mức.
11. **Notifications**, **Settings** (hạn mức, slippage, copy-trade, quyền riêng tư vị thế, khu vực).
12. **Coverage** công khai: % kèo theo venue.

## 13. Kiến trúc
```
Mobile — Expo / React Native (TS)
  Privy SDK (login, embedded Solana + EVM, session signer grant)
  UI: feed, trade sheet, charts; deep links; push (Expo notifications)

API Gateway — FastAPI (Python 3.12)
  auth (Privy JWT) · REST + WebSocket (giá, feed realtime)

Services
  indexer      (TS workers — dùng SDK chính chủ của venue)
  matcher      (Python — embeddings + LLM qua LiteLLM)
  router       (Rust gRPC — depth walk, split optimizer)
  executor     (TS workers — build/sign tx qua Privy session signer, state machine)
  bridge       (TS — BridgeProvider interface, multi-provider)
  sweeper / redeem-keeper / pm-amm-keeper (accrue) / resolver
  social       (Python — feed fan-out, follow, comment, leaderboard)
  positions    (TS — Helius webhooks Solana + EVM indexers → positions, PnL)
  notifier     (push)
  compliance   (region gating, venue rules)

Data: Supabase Postgres + pgvector · Redis (queue, cache giá, rate limit)
Infra: Hetzner + Coolify · Cloudflare Tunnel · RPC: Helius / OrbitFlare (free cho thí sinh — ghi credit) + RPC Polygon/BSC/Base
Observability: OpenTelemetry, Sentry, dashboard trạng thái lệnh
```
> Lý do executor/indexer/bridge viết **TypeScript**: SDK chính chủ của pm-AMM, World, Polymarket CLOB V2, predict.fun đều có bản TS. Python giữ cho API, social, matcher; Rust cho router.

### Data model (rút gọn)
```sql
users(id, privy_id, handle, avatar, region, created_at)
wallets(user_id, chain, address, kind)                         -- solana | evm
session_grants(user_id, signer_id, policy jsonb, expires_at, revoked_at)
venues(id, name, chain, collateral, enabled)
markets(id, venue_id, venue_market_id, title, category, outcomes jsonb,
        resolution_rules, resolution_source, close_time, status,
        best_bid, best_ask, depth jsonb, volume_24h, creator_user_id, embedding vector)
market_groups(id, canonical_title, category, close_time)
market_group_members(group_id, market_id, match_score, verdict, verified_by)
orders(id, user_id, group_id, outcome, side, usd_in, shares_out_est, state,
       quote jsonb, legs jsonb, created_at, updated_at)            -- legs: venue, bridge, tx hashes
positions(user_id, market_id, outcome, shares, avg_price, realized_pnl)
balances_view  -- materialized: home USDC + in-flight + per-chain dust
follows(follower_id, followee_id) · copy_rules(user_id, target_id, per_trade, per_day, active)
posts(id, user_id, kind, market_id, order_id, body) · comments(...) · reactions(...)
pm_amm_markets(market_id, creator_id, seed_usdc, resolution_mode, bond, dispute_deadline, outcome)
disputes(id, market_id, reporter_id, bond, claim, status)
coverage_snapshots(venue_id, total_active, indexed, volume_total, volume_indexed, ts)
```

### API chính
```
GET  /markets?q&category&sort      GET /groups/{id}
POST /quote {group_id, outcome, side, usd|shares}   → quote_id, shares, avg_price, payout, eta
POST /orders {quote_id}             → order_id (stream trạng thái qua WS)
POST /markets/pm-amm               POST /markets/{id}/resolve-proposal  POST /disputes
GET  /feed?tab                      POST /follow  POST /copy-rules  POST /comments
GET  /me/balance  /me/positions  /me/orders
POST /deposit/intent               POST /withdraw (cần user ký)
GET  /coverage
```

## 14. Thứ tự thi công (phụ thuộc, không phải cắt scope)
```
[A] Monorepo + infra + Supabase schema
 ├─[B] Privy auth + ví Solana/EVM + session signer + policy ──┐
 ├─[C] Venue adapters (song song từng venue) ── [D] Indexer ── [E] Matcher ── [F] Router
 ├─[G] BridgeProvider + swap ─────────────────────────────────┤
 └─[H] Social core (users, follow, posts, comments)           │
[I] Executor state machine  ←── B, C, F, G
[J] Positions + PnL + Sweeper + Redeem keeper  ←── I
[K] pm-AMM create/LP/accrue keeper + Resolver/dispute/oracle adapters ←── B, C
[L] Mobile app toàn bộ màn hình ←── API của mọi khối trên
[M] Copy-trade tự động, leaderboard, notifications, share cards ←── H, I, J
[N] Coverage dashboard, compliance gating, observability, load test, security review
```
Chạy song song tối đa: C (mỗi venue một agent/nhánh), G, H, L (UI với mock API).

## 15. Thu nhập
- Phí app nhỏ cộng vào giá all-in (hiển thị trong breakdown).
- Polymarket builder fee (taker/maker, cấu hình được) · Kalshi builder code · chương trình builder của World/Jupiter/DFlow/predict.fun (TODO-verify).
- pm-AMM: phần phí creator khi app là creator (kèo chính thức) — creator user giữ 50% của họ.

## 16. Pitch
- **Vì sao pm-AMM** cho kèo social (câu bounty hỏi): kèo nhỏ, ngách, sống ngắn → CLOB không có market maker nên book trống; CPMM làm LP lỗ gần như toàn bộ khi gần hết hạn; LMSR cần operator trợ cấp; parimutuel không có giá liên tục nên không copy-trade được. pm-AMM dynamic giữ LVR đều và rút thanh khoản dần → creator seed nhỏ vẫn chạy được.
- **Cho Solana**: Solana là nơi giữ số dư của user; mọi thanh khoản prediction market (kể cả BNB/Base/Polygon) được kéo về cho user Solana.
- **Cho World**: thêm order flow và user mobile vào World.
- **Khác Agg / Jupiter**: họ là terminal so giá. Mình là **mạng xã hội** mobile kiểu FOMO + kèo social trên pm-AMM; aggregation là nền.
- Số liệu live: coverage %, số kèo pm-AMM do user tạo, volume mainnet, số user.

## 17. Rủi ro
| Rủi ro | Giảm thiểu |
|---|---|
| Độ trễ bridge làm lệch giá | Phạt độ trễ trong router, re-quote, inventory buffer, refund tự động |
| API beta đổi (Jupiter, predict.fun REST) | Adapter + contract test chạy hằng ngày, có nguồn dự phòng (DFlow) |
| Nhà cung cấp bridge ngừng dịch vụ | `BridgeProvider` đa nguồn |
| Session signer bị lạm dụng | Allowlist + hạn mức + thời hạn + không bao giờ cho chuyển ra ngoài + audit log |
| Gộp nhầm kèo khác luật | Matcher bảo thủ + duyệt tay + hiển thị luật gốc |
| Resolve kèo social bị thao túng | Oracle khi được, bond + dispute, giới hạn size |
| Pháp lý theo khu vực (Kalshi, Polymarket…) | Gate theo khu vực ở adapter, điều khoản rõ |
| pm-AMM chưa audit | Giới hạn seed/vị thế, theo dõi upgrade authority |

## 18. TODO-verify trước khi code (đọc docs thật, không đoán)
- [ ] Privy: tính năng session signer / delegated signing + policy engine cho **cả Solana và EVM**; giới hạn hiện tại.
- [ ] Jupiter Prediction API: endpoint đặt lệnh/bán/redeem, % kèo Polymarket được phủ, phí, điều kiện khu vực, builder program.
- [x] ~~DFlow~~ — không còn sản phẩm (§0.12).
- [ ] World: program ID, API key/whitelist, builder fee, flow CASH.
- [ ] Polymarket CLOB V2: collateral hiện tại trên Polygon, builder fee limits, relayer tiers.
- [ ] predict.fun: collateral thật (USDT vs USDC), Predict Account flow, rate limit.
- [ ] Opinion, Limitless: SDK, auth, collateral, ký lệnh.
- [ ] pm-AMM: API reference (`doc/api-reference.md`), instruction multi-outcome, accrue, quyền tạo market.
- [ ] Bridge providers: hỗ trợ Solana↔Polygon/BSC/Base, phí, thời gian, SDK.
- [ ] Onramp hỗ trợ user Việt Nam/SEA.
- [ ] Luật hackathon: một sản phẩm nộp cả main track + bounty được không.

---

## 19. Thay đổi sau khi xác minh docs (2026-12-07) — ghi đè các mục trên nếu mâu thuẫn
Chi tiết + nguồn: `docs/venues/*.md`. Fixture response thật: `packages/venues/fixtures/`.

| # | SPEC cũ nói | Thực tế đã xác minh | Quyết định trong code |
|---|---|---|---|
| 1 | DFlow là nguồn Kalshi dự phòng | DFlow không còn sản phẩm prediction market; Kalshi đóng trên Solana | **Không có adapter DFlow**, venue `dflow` đã xoá khỏi schema. Không dùng dữ liệu Kalshi (điều khoản cấm) |
| 2 | Jupiter phủ Polymarket + Kalshi | Jupiter Prediction API thực tế chỉ còn Polymarket; mua Kalshi trả `kalshi_buys_disabled` | Indexer không bao giờ gọi `provider=kalshi`. Thêm Jupiter Forecast (`bisonfi`). Coverage = số kèo trade được theo từng nguồn |
| 3 | Bán/thắng → USDC | Jupiter trả **JupUSD**; lệnh mua tối thiểu **$5**; phí thực 2–5% notional (đọc từ `estimatedTotalFeeUsd`) | Luôn gửi `depositMint` = USDC. Số dư `$` = USDC + JupUSD (nếu tiền thắng về JupUSD, keeper đổi sang USDC). Báo giá all-in trừ `estimatedTotalFeeUsd` |
| 4 | "Không có bước claim" | Jupiter `claim` và pm-AMM `claim_winnings` đều cần chữ ký của người giữ | Keeper ký claim qua session signer của user (trong allowlist) → user vẫn không thấy bước claim. Chưa bật 1-tap → app tự bật ký trên máy |
| 5 | World có TS SDK, mở sẵn | Không có SDK; mọi call cần `x-api-key` (Google Form, 2–5 ngày); `/order` trả tx v1, phải gửi qua `lander.world.xyz`; không cần swap USDC↔CASH riêng (router của World tự làm) | Adapter `world` viết theo OpenAPI, **tắt cho tới khi có `WORLD_API_KEY`**. Cần xin key ngay |
| 6 | pm-AMM: L_eff ∝ √(1−t/T) | L_eff = L₀·√(end_ts − now) (giây còn lại) | Dùng math của SDK `@pm-amm/sdk@0.2.0`; rescale reserves về "now" trước khi báo giá |
| 7 | Creator "nhận phí" | Không có instruction thu phí: 50% phí vào thẳng ATA USDC của creator trong mỗi swap | Chỉ cần index để hiển thị |
| 8 | Resolver của app giữ authority + dispute | `market.authority` = creator; chỉ resolve tay sau `end_ts`; không có oracle/dispute on-chain | Thay bằng loại kèo có resolver riêng + đường huỷ (`docs/DECISIONS.md`); resolver keeper chốt theo Pyth hoặc đề xuất + dispute 24h off-chain |
| 9 | Bounty chấm "traction on-chain" | `hackathon.md` chỉ yêu cầu app dùng được + URL đã deploy trên **devnet** + repo | Chủ dự án xác nhận bounty chấm traction on-chain thật → **mainnet** (`PM_AMM_CLUSTER=mainnet`), devnet chỉ để test. Bản web (Expo web) để có URL deploy |
| 10 | Privy "session signer" | Tên hiện tại: **signers** (`useSigners().addSigners`); policy Solana không có hạn mức ngày/USD; `@privy-io/expo` cần dev build, không chạy web | Hạn mức $/lệnh và $/ngày do executor kiểm trước khi ký; policy Privy lo allowlist program + cấm chuyển ra ngoài. Web dùng `@privy-io/react-auth` |
| 11 | Deposit: Unifold/Relay/deBridge | Unifold đóng docs; deBridge không có deposit address | **Relay deposit address** (crypto) + **Privy funding / MoonPay** (thẻ, Apple Pay) |
| 12 | Kèo crew chốt bằng "nguồn công khai" (link) + creator đề xuất + dispute 24h | Không có ai chốt được tự động; creator biến mất / chốt sai là kẹt tiền | **D6:** kèo crew mới chỉ được tạo khi Forefi chốt tự động từ dữ liệu máy đọc được: Pyth (giá), Open-Meteo (thời tiết), FRED (kinh tế), API-Sports (thể thao). API sinh luật + thời gian từ lựa chọn dữ liệu; keeper chốt theo đúng luật đó. Kèo `source` cũ vẫn chạy luồng cũ. Bet vault: không dùng (`docs/venues/pm_amm_bet_vault.md`). Xem `docs/venues/{weather,fred,sports}.md` |
| 13 | Creator đặt bond khi tạo kèo crew | Kèo crew mới tự chốt bằng dữ liệu (D6): không có đề xuất/dispute nên bond không còn tác dụng | Bỏ bond khỏi luồng tạo kèo (UI + API, `total` = seed). Kèo cũ vẫn hiện bond. Lệch canvas `CreateMoney` (bỏ dòng bond) có chủ đích |

Cần người làm (không tự động được): xin `WORLD_API_KEY`; tạo app Privy (app id/secret, key quorum, policy); Relay API key; RPC key Helius/OrbitFlare.
