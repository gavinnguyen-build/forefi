import type { Outcome, PublicTrade, Side, VenueAdapter } from "@forefi/shared-types";
import { type Db, type Queryable, toJson, withTx } from "./db.js";
import { errMsg, type Logger, silentLogger } from "./log.js";
import { computeStats, PERIOD_MS, type Period, type StatMarket, type StatTrade } from "./stats.js";

export interface TrackedOptions {
  /** Cap on tracked wallets across all venues. */
  maxWallets: number;
  /** Observed volume before a wallet is promoted. */
  minVolumeMicros: bigint;
  /** Per-wallet refreshes per cycle. */
  walletsPerCycle: number;
  /** Pause between adapter calls; the venue's rate limit is shared by the whole org. */
  throttleMs: number;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  log?: Logger;
}

/** Adapters disagree on seconds vs milliseconds; anything before 2001 in ms is seconds. */
export function toMs(ts: number): number {
  return ts < 1e12 ? Math.round(ts * 1000) : Math.round(ts);
}

/** "whale 7xK…f3" — more characters are taken when the short form is taken. */
export function whaleHandle(address: string, extra = 0): string {
  return `whale ${address.slice(0, 3 + extra)}…${address.slice(-(2 + extra))}`;
}

const AVATAR_COLORS = ["#9945FF", "#14F195", "#FF4D8D", "#FFB547", "#4DA3FF"];
function colorFor(address: string): string {
  let h = 0;
  for (const ch of address) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length] ?? "#9945FF";
}

/** Creates (or finds) the `users(kind='tracked')` + `wallets(kind='tracked')` pair for an address. */
export async function ensureTrackedUser(db: Db, address: string): Promise<{ userId: string; created: boolean }> {
  return withTx(db, async (tx) => {
    // Serialises two workers promoting the same wallet.
    await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`tracked:${address}`]);
    const have = await tx.query<{ user_id: string }>("select user_id from wallets where address = $1", [address]);
    if (have.rows[0]) return { userId: have.rows[0].user_id, created: false };

    let userId: string | undefined;
    for (let extra = 0; extra < 12 && !userId; extra++) {
      const handle = whaleHandle(address, extra);
      const r = await tx.query<{ id: string }>(
        `insert into users (handle, display_name, avatar_color, kind)
         values ($1, $1, $2, 'tracked') on conflict (handle) do nothing returning id`,
        [handle, colorFor(address)],
      );
      userId = r.rows[0]?.id;
    }
    if (!userId) throw new Error("could not allocate a handle for tracked wallet");
    await tx.query(`insert into wallets (user_id, chain, address, kind) values ($1, 'solana', $2, 'tracked')`, [userId, address]);
    return { userId, created: true };
  });
}

/**
 * Trades of tracked wallets → `posts(kind='trade')`, deduped on `source_ref`
 * (= the venue's trade ref). Trades of wallets we do not track, or in markets
 * we have not indexed, are skipped. Returns the number of new posts.
 */
export async function ingestTrades(db: Queryable, trades: PublicTrade[]): Promise<number> {
  const rows = trades
    .filter((t) => t.ref && t.wallet && t.usd > 0n)
    .map((t) => ({
      venue: t.venue,
      venue_market_id: t.venueMarketId,
      wallet: t.wallet,
      outcome: t.outcome,
      side: t.side,
      usd: t.usd.toString(),
      price: t.price.toString(),
      ts: new Date(toMs(t.ts)).toISOString(),
      ref: t.ref,
    }));
  if (rows.length === 0) return 0;
  const r = await db.query(
    `insert into posts (user_id, kind, market_id, outcome, side, usd_micros, price_micros, source_ref, created_at)
     select distinct on (r.ref) w.user_id, 'trade', m.id, r.outcome, r.side, r.usd::bigint, r.price::bigint, r.ref, r.ts::timestamptz
       from jsonb_to_recordset($1::jsonb) as r(
            venue text, venue_market_id text, wallet text, outcome text, side text, usd text, price text, ts text, ref text)
       join wallets w on w.address = r.wallet and w.kind = 'tracked'
       join markets m on m.venue_id = r.venue and m.venue_market_id = r.venue_market_id
      order by r.ref
     on conflict (source_ref) do nothing`,
    [toJson(rows)],
  );
  return r.rowCount ?? 0;
}

/** Recomputes `user_stats` for every period from the user's trade posts. */
export async function recomputeStats(db: Queryable, userId: string, now: Date): Promise<void> {
  const r = await db.query<{
    market_id: string;
    outcome: Outcome;
    side: Side;
    usd_micros: bigint;
    price_micros: bigint;
    created_at: Date;
    status: string;
    result: Outcome | null;
    category: string;
  }>(
    `select p.market_id, p.outcome, p.side, p.usd_micros, p.price_micros, p.created_at, m.status, m.result, e.category
       from posts p join markets m on m.id = p.market_id join events e on e.id = m.event_id
      where p.user_id = $1 and p.kind = 'trade' and p.usd_micros is not null and p.price_micros is not null
        and p.outcome in ('yes','no') and p.side in ('buy','sell')`,
    [userId],
  );
  const trades: StatTrade[] = [];
  const markets = new Map<string, StatMarket>();
  for (const x of r.rows) {
    trades.push({ marketId: x.market_id, outcome: x.outcome, side: x.side, usd: x.usd_micros, price: x.price_micros, ts: x.created_at.getTime() });
    markets.set(x.market_id, { status: x.status, result: x.result, category: x.category });
  }
  for (const period of Object.keys(PERIOD_MS) as Period[]) {
    const win = PERIOD_MS[period];
    const st = computeStats(trades, markets, win === null ? null : now.getTime() - win);
    await db.query(
      `insert into user_stats (user_id, period, pnl_micros, volume_micros, wins, losses, roi_bps, top_category, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict (user_id, period) do update set
         pnl_micros = excluded.pnl_micros, volume_micros = excluded.volume_micros, wins = excluded.wins,
         losses = excluded.losses, roi_bps = excluded.roi_bps, top_category = excluded.top_category,
         updated_at = excluded.updated_at`,
      [userId, period, st.pnl.toString(), st.volume.toString(), st.wins, st.losses, st.roiBps, st.topCategory, now],
    );
  }
}

/**
 * Tracked wallets for one venue (SPEC §0.8). Discovery works from the public
 * trade feed only: wallets are ranked by the volume we observed and the biggest
 * are promoted until the cap is reached. Everything goes through
 * `adapter.listPublicTrades` (CLAUDE.md #3).
 */
export class TrackedWallets {
  private readonly observed = new Map<string, bigint>();
  private readonly seenRefs = new Set<string>();
  private readonly lastRefreshed = new Map<string, number>();
  private readonly lastTradeTs = new Map<string, number>();
  /** Addresses already looked at for promotion (tracked, or a real user's wallet). */
  private readonly settled = new Set<string>();
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: Logger;

  constructor(
    private readonly db: Db,
    private readonly adapter: VenueAdapter,
    private readonly opts: TrackedOptions,
  ) {
    this.now = opts.now ?? (() => new Date());
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.log = opts.log ?? silentLogger;
  }

  get supported(): boolean {
    return typeof this.adapter.listPublicTrades === "function";
  }

  /** Reads the global feed once and adds each new trade to its wallet's observed volume. */
  async discover(): Promise<PublicTrade[]> {
    if (!this.adapter.listPublicTrades) return [];
    const trades = await this.adapter.listPublicTrades({ limit: 100 });
    for (const t of trades) {
      if (!t.ref || this.seenRefs.has(t.ref)) continue;
      this.seenRefs.add(t.ref);
      this.observed.set(t.wallet, (this.observed.get(t.wallet) ?? 0n) + t.usd);
    }
    if (this.seenRefs.size > 50_000) this.seenRefs.clear();
    return trades;
  }

  /** Promotes the biggest observed wallets while there is room under the cap. */
  async promote(): Promise<string[]> {
    const c = await this.db.query<{ n: bigint }>("select count(*) as n from wallets where kind = 'tracked'");
    let room = this.opts.maxWallets - Number(c.rows[0]?.n ?? 0n);
    if (room <= 0) return [];
    const ranked = [...this.observed.entries()]
      .filter(([a, v]) => v >= this.opts.minVolumeMicros && !this.settled.has(a))
      .sort((a, b) => (a[1] === b[1] ? a[0].localeCompare(b[0]) : a[1] > b[1] ? -1 : 1));
    const promoted: string[] = [];
    for (const [address] of ranked) {
      if (room <= 0) break;
      // Never shadow a real user's wallet.
      const r = await ensureTrackedUser(this.db, address);
      this.settled.add(address);
      if (r.created) {
        promoted.push(address);
        room--;
      }
    }
    return promoted;
  }

  /** Tracked wallets that belong to this venue: no posts yet, or posts in this venue's markets. */
  async wallets(): Promise<{ userId: string; address: string }[]> {
    const r = await this.db.query<{ user_id: string; address: string }>(
      `select w.user_id, w.address from wallets w
        where w.kind = 'tracked'
          and (not exists (select 1 from posts p where p.user_id = w.user_id)
               or exists (select 1 from posts p join markets m on m.id = p.market_id
                           where p.user_id = w.user_id and m.venue_id = $1))
        order by w.created_at, w.address`,
      [this.adapter.id],
    );
    return r.rows.map((x) => ({ userId: x.user_id, address: x.address }));
  }

  /** Pulls one wallet's recent trades, stores the new ones and refreshes its stats. */
  async refreshWallet(w: { userId: string; address: string }): Promise<number> {
    if (!this.adapter.listPublicTrades) return 0;
    const since = this.lastTradeTs.get(w.address);
    const trades = await this.adapter.listPublicTrades({ wallet: w.address, since, limit: 100 });
    const mine = trades.filter((t) => t.wallet === w.address);
    const added = await ingestTrades(this.db, mine);
    let newest = since ?? 0;
    for (const t of mine) if (t.ts > newest) newest = t.ts;
    if (newest > 0) this.lastTradeTs.set(w.address, newest);
    this.lastRefreshed.set(w.address, this.now().getTime());
    await recomputeStats(this.db, w.userId, this.now());
    return added;
  }

  /** discover → promote → store feed trades → refresh the stalest wallets, spaced by the throttle. */
  async cycle(): Promise<{ discovered: number; promoted: number; posts: number; refreshed: number }> {
    const out = { discovered: 0, promoted: 0, posts: 0, refreshed: 0 };
    if (!this.supported) return out;

    const feed = await this.discover();
    out.discovered = feed.length;
    out.promoted = (await this.promote()).length;
    out.posts += await ingestTrades(this.db, feed);

    const all = await this.wallets();
    const stalest = all
      .sort((a, b) => (this.lastRefreshed.get(a.address) ?? 0) - (this.lastRefreshed.get(b.address) ?? 0))
      .slice(0, this.opts.walletsPerCycle);
    for (const w of stalest) {
      await this.sleep(this.opts.throttleMs);
      try {
        out.posts += await this.refreshWallet(w);
        out.refreshed++;
      } catch (e) {
        this.log.warn("tracked wallet refresh failed", { venue: this.adapter.id, error: errMsg(e) });
        this.lastRefreshed.set(w.address, this.now().getTime());
      }
    }
    this.log.info("tracked cycle", { venue: this.adapter.id, ...out });
    return out;
  }
}
