# services/router

Rust gRPC service (tonic) implementing `packages/proto/router.proto`: one order goes to exactly one venue (SPEC §0.7, §7).

## Run

```sh
cargo run --release            # listens on 0.0.0.0:8791
ROUTER_PORT=9000 LOG_FORMAT=pretty cargo run
```

No system `protoc` is needed: `build.rs` compiles the proto with `protox` + `tonic-prost-build`.

| Env | Default | Meaning |
|---|---|---|
| `ROUTER_PORT` | `8791` | TCP port |
| `ROUTER_HOST` | `0.0.0.0` | Bind IP (use `127.0.0.1` to keep it local) |
| `RUST_LOG` | `info` | `tracing` filter, e.g. `forefi_router=debug` |
| `LOG_FORMAT` | `json` | `pretty` for human-readable logs |

SIGINT / SIGTERM drain in-flight requests, then exit.

## Behaviour

Units: USDC micros, share micros, price = USDC micros per whole share. Integer math only (u64 on the wire, u128 inside).

**PickVenue**
- BUY: candidates with `expires_at_ms > now_ms`, `shares > 0`, `usd_micros > 0`; most shares per USDC wins (cross-multiplied u128); tie → lower `eta_ms`; tie → smallest venue id.
- SELL: only a live candidate whose `venue == held_venue`.
- Nothing acceptable → `index = -1` and a `reason`. `shares_per_usd` = `shares * 1e6 / usd_micros` (floor).
- `max_slippage_bps` is not used: candidates carry no reference price, so slippage is enforced by the caller.

**WalkDepth** (levels best first; zero-price / zero-size levels are skipped)
- BUY: fee = `ceil(usd_micros * fee_bps / 10000)` comes off the input, the rest is spent down the asks (shares floored, fill cost rounded up). `usd_micros` in the response is the all-in cost and never exceeds the input; if the budget is not fully spent the fee is charged only on what was spent.
- SELL: sells `shares` down the bids, proceeds floored per level, fee (rounded up) taken from the total; `usd_micros` is net proceeds.
- `avg_price_micros` is all-in (`usd_micros / shares`; buy rounds up, sell down); `worst_price_micros` is the worst level touched, before fees.
- `exhausted` = the book ran out before the order was filled. Empty book → zeros + `exhausted`.

**Errors**: `INVALID_ARGUMENT` for `SIDE_UNSPECIFIED` or `fee_bps > 10000`; `OUT_OF_RANGE` if a total cannot fit in u64.

## Checks

```sh
cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
```
