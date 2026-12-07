import { describe, expect, it } from "vitest";
import type { AdvancedInfo, CrewSettledBy } from "@forefi/shared-types";
import { ceilTo, earliest, fromNow, leadLine, presetSub, presets, summary } from "../src/features/create/when";
import { ruleRows } from "../src/features/create/ruleRows";
import { txRows } from "../src/features/money/txRows";
import { shortPrice } from "../src/features/discover/price";

// Local wall-clock dates: the sheet works in the device's zone, so the tests do too.
const at = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0);

describe("Price at presets", () => {
  it("offers minutes-away presets only when the server allows them (demo lead < 60)", () => {
    const now = at(2026, 12, 8, 3, 12); // a Tuesday
    const demo = presets(now, 7);
    expect(demo.map((p) => p.label)).toEqual(["In 8 min", "In 15 min", "In 1 hour", "Tonight", "Tomorrow", "This Friday"]);
    expect(demo[0]!.at.getTime() - now.getTime()).toBe(8 * 60_000);
    const prod = presets(now, 60);
    expect(prod.map((p) => p.label)).toEqual(["In 2 hours", "Tonight", "Tomorrow", "This Friday", "In a week"]);
    expect(prod.every((p) => p.at.getTime() >= earliest(now, 60))).toBe(true);
  });

  it("drops presets that are too soon and names the coming Friday", () => {
    const late = at(2026, 12, 10, 22, 30); // Thursday night: tonight is gone, Friday is tomorrow
    const labels = presets(late, 60).map((p) => p.label);
    expect(labels).not.toContain("Tonight");
    expect(labels).toContain("Next Friday");
    const fri = presets(late, 60).find((p) => p.key === "friday")!;
    expect(fri.at.getDay()).toBe(5);
    expect(fri.at.getDate()).toBe(18);
  });

  it("respects a `min` time (after trading stops)", () => {
    const now = at(2026, 12, 8, 9, 0);
    const min = at(2026, 12, 9, 0, 0);
    expect(presets(now, 7, min).every((p) => p.at > min)).toBe(true);
  });

  it("rounds and words times", () => {
    expect(ceilTo(at(2026, 12, 8, 3, 12).getTime() + 1, 5).getMinutes()).toBe(15);
    const now = at(2026, 12, 8, 3, 12);
    expect(presetSub(at(2026, 12, 8, 21, 0), now)).toBe("Today 21:00");
    expect(presetSub(at(2026, 12, 9, 12, 0), now)).toBe("Tomorrow 12:00");
    expect(presetSub(at(2026, 12, 11, 17, 0), now)).toBe("Fri 17:00");
    expect(presetSub(at(2026, 12, 18, 12, 0), now)).toBe("Dec 18, 12:00");
    expect(fromNow(at(2026, 12, 8, 3, 20), now)).toBe("in 8 min");
    expect(fromNow(at(2026, 12, 8, 4, 17), now)).toBe("in 1 h 5 min");
    expect(summary(at(2026, 12, 9, 12, 0), now)).toEqual({ main: "Wed, Dec 9 · 12:00", sub: "Tomorrow · in 33 h" });
    expect(summary(at(2026, 12, 11, 17, 0), now)).toEqual({ main: "Fri, Dec 11 · 17:00", sub: "in 3 days" });
    expect(leadLine(7)).toBe("Pick a time at least 7 min from now.");
    expect(leadLine(60)).toBe("Pick a time at least an hour from now.");
  });
});

describe("rule rows", () => {
  const stops = "2026-12-07T19:23:00Z";
  const local = (iso: string) => {
    const d = new Date(iso);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()]} ${d.getDate()}, ${p(d.getHours())}:${p(d.getMinutes())}`;
  };

  it("turns a price rule into the rows people read, in local time", () => {
    const sb: CrewSettledBy = { kind: "price_feed", symbol: "SOL", op: ">", value: "59.54", at: stops };
    expect(ruleRows(sb, { tradingStops: stops, resultBy: "2026-12-07T19:28:00Z" })).toEqual([
      { label: "Yes if", value: "SOL above $59.54" },
      { label: "Checked at", value: local(stops) },
      { label: "Source", value: "Pyth price" },
      { label: "Trading stops", value: local(stops) },
      { label: "Settles", value: `Automatically · by ${local("2026-12-07T19:28:00Z")}` },
    ]);
    expect(ruleRows({ kind: "price_feed", symbol: "EUR/USD", op: "<", value: "1.05" }, { tradingStops: stops })[0]).toEqual({ label: "Yes if", value: "EUR/USD below 1.05" });
  });

  it("covers weather, sports and legacy markets", () => {
    const place = { id: "1", name: "Hanoi", country: "VN", lat: "21", lon: "105", timezone: "Asia/Bangkok" };
    expect(ruleRows({ kind: "weather", place, metric: "rain", date: "2026-12-09" }, { tradingStops: stops }).slice(0, 2)).toEqual([
      { label: "Yes if", value: "Any rain (0.1 mm or more)" },
      { label: "Day", value: "Dec 9 in Hanoi" },
    ]);
    const game: CrewSettledBy = { kind: "sports", sport: "football", fixtureId: "9", league: "EPL", home: "Arsenal", away: "Chelsea", kickoff: stops, pick: "home" };
    expect(ruleRows(game, { tradingStops: stops })[0]).toEqual({ label: "Yes if", value: "Arsenal win" });
    expect(ruleRows(null, { tradingStops: stops }, "example.com")).toEqual([
      { label: "Source", value: "example.com" },
      { label: "Trading stops", value: local(stops) },
    ]);
  });
});

describe("Advanced transaction rows", () => {
  const orders: AdvancedInfo["orders"] = [
    { id: "a", venue: "jupiter", title: "Paper", action: "Buy YES", usd: "10000000", at: stops(), demo: true, legs: [{ step: "Demo trade (paper, live price, no transaction)" }] },
    {
      id: "b",
      venue: "pm_amm",
      title: "SOL",
      action: "Settle",
      usd: null,
      at: stops(),
      demo: false,
      legs: [
        { step: "resolve", signature: "sig1", explorerUrl: "https://explorer.solana.com/tx/sig1?cluster=devnet" },
        { step: "collect", signature: "sig2", explorerUrl: "https://explorer.solana.com/tx/sig2?cluster=devnet" },
      ],
    },
    { id: "c", venue: "pm_amm", title: "SOL", action: "Sell NO", usd: "5000000", at: stops(), demo: false, legs: [{ step: "sell", signature: "sig3", explorerUrl: "https://explorer.solana.com/tx/sig3?cluster=devnet" }] },
  ];
  function stops() {
    return "2026-12-07T19:23:00Z";
  }

  it("one row per transaction; demo trades are one untappable row", () => {
    const rows = txRows(orders);
    expect(rows.map((r) => [r.action, r.usd, r.demo, r.url])).toEqual([
      ["Buy YES", "10000000", true, null],
      ["Market settled", null, false, "https://explorer.solana.com/tx/sig1?cluster=devnet"],
      ["Winnings collected", null, false, "https://explorer.solana.com/tx/sig2?cluster=devnet"],
      ["Sell NO", "5000000", false, "https://explorer.solana.com/tx/sig3?cluster=devnet"],
    ]);
  });
});

describe("shortPrice", () => {
  it("shows two decimals (four under 10) without float math", () => {
    expect(shortPrice("59.71234")).toBe("59.71");
    expect(shortPrice("59.5")).toBe("59.50");
    expect(shortPrice("68000")).toBe("68,000");
    expect(shortPrice("1.23456")).toBe("1.2345");
  });
});
