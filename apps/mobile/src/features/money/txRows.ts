/** Settings → Advanced → Transactions rows (the one place transactions appear). */
import type { AdvancedInfo } from "@forefi/shared-types";

const STEP_LABEL: Record<string, string> = { create: "Open market", buy: "Buy", sell: "Sell", liquidity: "Add to pool", resolve: "Market settled", collect: "Winnings collected", redeem: "Winnings collected" };
/** Legs that move the order's own money: they carry its action and amount. */
const MONEY_STEPS = new Set(["buy", "sell", "create", "liquidity"]);

export interface TxRow {
  key: string;
  action: string;
  title: string;
  usd: string | null;
  at: string | null;
  url: string | null;
  demo: boolean;
}

/** One compact row per transaction (a demo trade has none: one row, not tappable). */
export function txRows(orders: AdvancedInfo["orders"]): TxRow[] {
  return orders.flatMap((o): TxRow[] => {
    const title = o.title ?? "";
    const demo = o.demo ?? o.legs.every((l) => !l.signature);
    if (demo) return [{ key: o.id, action: o.action ?? "Trade", title, usd: o.usd ?? null, at: o.at ?? null, url: null, demo: true }];
    return o.legs
      .filter((l) => l.signature)
      .map((l, i) => {
        const money = MONEY_STEPS.has(l.step);
        const action = money && l.step !== "create" && o.action ? o.action : (STEP_LABEL[l.step] ?? "Transaction");
        return { key: `${o.id}:${i}`, action, title, usd: money ? (o.usd ?? null) : null, at: o.at ?? null, url: l.explorerUrl ?? null, demo: false };
      });
  });
}

