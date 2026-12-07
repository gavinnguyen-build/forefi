/** The market being opened (24–27). One draft shared by the four screens; maps to `CreateMarketReq`.
 *  Crew markets settle only from data (docs/DECISIONS.md D6): step 1 picks the data, the API turns it into the
 *  fixed rule + times + a suggested question (`DataPreview`), step 2 lets the creator reword the question. */
import { create } from "zustand";
import type { CreateMarketReq, CrewSettledBy, DataOp, DataPreview, EconChoice, FixtureChoice, MoneyStr, PriceChoice, SportsPick, UserLite, WeatherMetric, WeatherPlace } from "@forefi/shared-types";

export type DataKind = "price" | "weather" | "econ" | "sports";
export const DATA_TABS: { key: DataKind; label: string }[] = [
  { key: "price", label: "Price" },
  { key: "weather", label: "Weather" },
  { key: "econ", label: "Economy" },
  { key: "sports", label: "Sports" },
];

export const SEEDS: MoneyStr[] = ["25000000", "50000000", "100000000", "250000000"];
/** Honesty bond drawn on 26. The contract has no endpoint that quotes it. */
export const BOND: MoneyStr = "20000000";

export interface DataDraft {
  kind: DataKind;
  price: PriceChoice | null;
  priceAt: string | null;
  weatherPlace: WeatherPlace | null;
  weatherMetric: WeatherMetric;
  weatherDate: string | null;
  econ: EconChoice | null;
  econPeriod: string | null;
  fixture: FixtureChoice | null;
  pick: SportsPick | null;
  op: DataOp;
  value: string;
}

export interface Draft extends DataDraft {
  /** What the server made of the data choice (step 1 → 2). */
  preview: DataPreview | null;
  /** The settledBy the preview was made for (to notice a changed choice). */
  previewFor: string | null;
  question: string;
  /** Local file uri, preview only — never sent. */
  coverUrl: string | null;
  startingOddsPct: number;
  seed: MoneyStr;
  bond: MoneyStr;
  visibility: CreateMarketReq["visibility"];
  tagged: UserLite[];
}

const empty = (): Draft => ({
  kind: "price",
  price: null,
  priceAt: null,
  weatherPlace: null,
  weatherMetric: "temp_max",
  weatherDate: null,
  econ: null,
  econPeriod: null,
  fixture: null,
  pick: null,
  op: ">",
  value: "",
  preview: null,
  previewFor: null,
  question: "",
  coverUrl: null,
  startingOddsPct: 50,
  seed: "100000000",
  bond: BOND,
  visibility: "crew",
  tagged: [],
});

interface Store extends Draft {
  set: (p: Partial<Draft>) => void;
  /** Takes a fresh preview; the question follows it unless the creator already reworded it. */
  setPreview: (p: DataPreview, forKey: string) => void;
  toggleTag: (u: UserLite) => void;
  reset: () => void;
}

export const useDraft = create<Store>((set) => ({
  ...empty(),
  set: (p) => set(p),
  setPreview: (p, forKey) =>
    set((s) => ({
      preview: p,
      previewFor: forKey,
      question: !s.question.trim() || s.question.trim() === s.preview?.question || s.previewFor !== forKey ? p.question : s.question,
    })),
  toggleTag: (u) => set((s) => ({ tagged: s.tagged.some((t) => t.id === u.id) ? s.tagged.filter((t) => t.id !== u.id) : [...s.tagged, u] })),
  reset: () => set(empty()),
}));

const isNumber = (s: string, signed = false) => (signed ? /^-?\d+(\.\d+)?$/ : /^\d+(\.\d+)?$/).test(s.trim());

/** The data choice as the API wants it, or null while incomplete. */
export function settledBy(d: DataDraft): CrewSettledBy | null {
  const value = d.value.trim();
  switch (d.kind) {
    case "price":
      return d.price && d.priceAt && isNumber(value) ? { kind: "price_feed", symbol: d.price.symbol, feedId: d.price.feedId, op: d.op, value, at: d.priceAt } : null;
    case "weather":
      if (!d.weatherPlace || !d.weatherDate) return null;
      if (d.weatherMetric === "rain") return { kind: "weather", place: d.weatherPlace, metric: "rain", date: d.weatherDate };
      return isNumber(value, d.weatherMetric === "temp_max") ? { kind: "weather", place: d.weatherPlace, metric: d.weatherMetric, op: d.op, value, date: d.weatherDate } : null;
    case "econ":
      return d.econ && d.econPeriod && isNumber(value) ? { kind: "econ", seriesId: d.econ.seriesId, period: d.econPeriod, op: d.op, value } : null;
    case "sports": {
      const f = d.fixture;
      return f && d.pick ? { kind: "sports", sport: f.sport, fixtureId: f.fixtureId, league: f.league, home: f.home, away: f.away, kickoff: f.kickoff, pick: d.pick } : null;
    }
  }
}

export const dataKey = (d: DataDraft): string | null => {
  const sb = settledBy(d);
  return sb ? JSON.stringify(sb) : null;
};

export function dataValid(d: Draft): boolean {
  return settledBy(d) !== null;
}

/** Step 2 can go on: a preview for the current choice and a question of 10–140 characters. */
export function questionValid(d: Draft): boolean {
  const q = d.question.trim();
  return !!d.preview?.ok && d.previewFor === dataKey(d) && q.length >= 10 && q.length <= 140;
}

/** Kept for the review screen: everything about the rules is now fixed by the preview. */
export function rulesValid(d: Draft): boolean {
  return questionValid(d) && new Date(d.preview!.tradingStops).getTime() > Date.now();
}

export function moneyValid(d: Draft): boolean {
  const multi = d.preview?.answers !== undefined && d.preview.answers !== "yes_no";
  return (multi || (d.startingOddsPct >= 1 && d.startingOddsPct <= 99)) && BigInt(d.seed) > 0n && (d.visibility !== "tagged" || d.tagged.length > 0);
}

/** `CreateMarketReq` from the draft; the rule, answers and times are the server's (the server re-derives them anyway). */
export function toReq(d: Draft): CreateMarketReq | null {
  const sb = settledBy(d);
  const p = d.preview;
  if (!sb || !p) return null;
  return {
    question: d.question.trim(),
    // Uploading a picked photo is not in the API contract: the draft's cover is a local preview and is never sent.
    coverUrl: null,
    answers: p.answers,
    category: p.category,
    yesIf: p.yesIf,
    settledBy: sb,
    tradingStops: p.tradingStops,
    resultBy: p.resultBy,
    startingOddsPct: Math.round(d.startingOddsPct),
    seed: d.seed,
    bond: d.bond,
    visibility: d.visibility,
    tagged: d.tagged.map((u) => u.id),
  };
}

/** Proof links on the legacy Resolve / Dispute screens (markets made before D6). */
export const cleanUrl = (s: string) => {
  const t = s.trim();
  return /^https?:\/\//i.test(t) ? t : `https://${t}`;
};

/** "Sài Gòn (GMT+7)" from the device. */
export function localZone(): string {
  let city = "";
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
    city = (tz.split("/").pop() ?? "").replace(/_/g, " ");
  } catch {
    /* no Intl zone */
  }
  const off = -new Date().getTimezoneOffset();
  const h = Math.floor(Math.abs(off) / 60);
  const m = Math.abs(off) % 60;
  const gmt = `GMT${off < 0 ? "−" : "+"}${h}${m ? `:${String(m).padStart(2, "0")}` : ""}`;
  return city ? `${city} (${gmt})` : gmt;
}
