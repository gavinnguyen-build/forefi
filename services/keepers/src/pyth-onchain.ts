/**
 * Pyth prices read ON CHAIN from Solana price feed accounts (docs/venues/pyth.md → "On-chain on Solana devnet").
 * No API key: used when PYTH_API_KEY is empty (Hermes refuses keyless reads).
 *
 *  - Account: PDA of the Pyth push oracle `pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT`, seeds
 *    [shard_id u16 LE, feed_id 32 bytes]; shard 0 is the sponsored one. Owner: Pyth receiver
 *    `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ`. Same ids on mainnet and devnet.
 *  - Data (`PriceUpdateV2`, 134 bytes): 8 discriminator, write_authority 32, verification_level (Partial = tag 0 + u8,
 *    Full = tag 1), then PriceFeedMessage: feed_id 32, price i64, conf u64, exponent i32, publish_time i64,
 *    prev_publish_time i64, ema_price i64, ema_conf u64; posted_slot u64.
 *  - The account holds only the LATEST update, so this source keeps the updates it has seen (per feed, in memory)
 *    and answers `priceAt(t)` like Hermes does: the first update published at or after `t`. When it only saw
 *    updates before `t` it answers null (wait); when every update it saw is after `t + skew` it falls back to the
 *    closest one (the resolver still rejects anything more than MAX_PRICE_SKEW_SECS away).
 *  - Only Full-verification updates for the requested feed id, in an account owned by the receiver, are accepted.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { PYTH_FEEDS, type PriceSource, type PythPrice, baseSymbol } from "./pyth.js";

export const PYTH_PUSH_ORACLE = "pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT";
export const PYTH_RECEIVER = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";
export const PRICE_UPDATE_V2_LEN = 134;
/** Anchor discriminator of `PriceUpdateV2` (first 8 bytes of every real account; checked against devnet fixtures). */
export const PRICE_UPDATE_V2_DISCRIMINATOR = Buffer.from([0x22, 0xf1, 0x23, 0x63, 0x9d, 0x7e, 0xf4, 0xcd]);

/**
 * Feeds whose shard-0 account is kept fresh on Solana devnet (measured 2026-12-07: SOL every ~5–45 s,
 * BTC ~40–65 s, ETH up to ~5 min). Others exist on devnet but were hours to months old.
 */
export const DEVNET_LIVE_FEEDS = ["SOL", "BTC", "ETH"] as const;

export function priceFeedAccount(feedId: string, shard = 0): PublicKey {
  const id = Buffer.from(feedId.replace(/^0x/, ""), "hex");
  if (id.length !== 32) throw new Error("feed id must be 32 bytes");
  const s = Buffer.alloc(2);
  s.writeUInt16LE(shard, 0);
  return PublicKey.findProgramAddressSync([s, id], new PublicKey(PYTH_PUSH_ORACLE))[0];
}

export interface ParsedPriceUpdate extends PythPrice {
  verification: "full" | "partial";
  postedSlot: bigint;
}

/** Parses a PriceUpdateV2 account. Throws on anything that is not one. */
export function parsePriceUpdateV2(data: Buffer): ParsedPriceUpdate {
  if (data.length < PRICE_UPDATE_V2_LEN - 1) throw new Error("not a PriceUpdateV2 account (size)");
  if (!data.subarray(0, 8).equals(PRICE_UPDATE_V2_DISCRIMINATOR)) throw new Error("not a PriceUpdateV2 account (discriminator)");
  let o = 8 + 32;
  const tag = data[o];
  if (tag !== 0 && tag !== 1) throw new Error("bad verification level");
  o += tag === 0 ? 2 : 1;
  const feedId = data.subarray(o, o + 32).toString("hex");
  o += 32;
  const price = data.readBigInt64LE(o);
  o += 8;
  const conf = data.readBigUInt64LE(o);
  o += 8;
  const expo = data.readInt32LE(o);
  o += 4;
  const publishTime = Number(data.readBigInt64LE(o));
  o += 8 + 8 + 8 + 8; // publish_time, prev_publish_time, ema_price, ema_conf
  const postedSlot = data.readBigUInt64LE(o);
  return { feedId, price, conf, expo, publishTime, verification: tag === 1 ? "full" : "partial", postedSlot };
}

export interface AccountReader {
  getAccountInfo(key: PublicKey): Promise<{ owner: PublicKey; data: Buffer } | null>;
}

/** Picks the update that answers "price for time t" from what was seen (sorted or not). */
export function pickUpdate(seen: readonly PythPrice[], t: number, skewSecs: number): PythPrice | null {
  if (seen.length === 0) return null;
  const sorted = [...seen].sort((a, b) => a.publishTime - b.publishTime);
  const after = sorted.find((p) => p.publishTime >= t);
  if (!after) return null; // only older updates so far: the next one may still be within the window
  if (after.publishTime - t <= skewSecs) return after;
  // The first update we saw after t is too late: use the closest earlier one if it is close enough.
  const before = [...sorted].reverse().find((p) => p.publishTime < t);
  if (before && t - before.publishTime <= skewSecs) return before;
  return after;
}

export function createOnchainPyth(cfg: { rpcUrl?: string; reader?: AccountReader; skewSecs?: number; keep?: number }): PriceSource & { observe(feedId: string): Promise<PythPrice | null> } {
  const reader: AccountReader = cfg.reader ?? new Connection(cfg.rpcUrl ?? "https://api.devnet.solana.com", "confirmed");
  const skew = cfg.skewSecs ?? 60;
  const keep = cfg.keep ?? 200;
  const history = new Map<string, PythPrice[]>();

  async function observe(feedId: string): Promise<PythPrice | null> {
    const id = feedId.replace(/^0x/, "").toLowerCase();
    const info = await reader.getAccountInfo(priceFeedAccount(id));
    if (!info) return null;
    if (info.owner.toBase58() !== PYTH_RECEIVER) throw new Error("price feed account is not owned by the Pyth receiver");
    const u = parsePriceUpdateV2(Buffer.from(info.data));
    if (u.feedId !== id) throw new Error("price feed account holds another feed");
    if (u.verification !== "full") return null;
    const p: PythPrice = { feedId: id, price: u.price, conf: u.conf, expo: u.expo, publishTime: u.publishTime };
    const list = history.get(id) ?? [];
    if (!list.some((x) => x.publishTime === p.publishTime)) {
      list.push(p);
      if (list.length > keep) list.splice(0, list.length - keep);
      history.set(id, list);
    }
    return p;
  }

  return {
    observe,
    async feedId(symbol) {
      const sym = baseSymbol(symbol);
      return sym ? (PYTH_FEEDS[sym] ?? null) : null;
    },
    async priceAt(feedId, publishTime) {
      await observe(feedId);
      return pickUpdate(history.get(feedId.replace(/^0x/, "").toLowerCase()) ?? [], Math.floor(publishTime), skew);
    },
  };
}
