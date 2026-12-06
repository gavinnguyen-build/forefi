/** The market being opened (24–27). One draft shared by the four screens; maps to `CreateMarketReq`. */
import { create } from "zustand";
import type { Category, CreateMarketReq, MoneyStr, UserLite } from "@forefi/shared-types";

export type CreateCategory = Extract<Category, "sports" | "crypto" | "weather" | "culture" | "local">;
export const CATEGORIES: { key: CreateCategory; label: string }[] = [
  { key: "sports", label: "Sports" },
  { key: "crypto", label: "Crypto" },
  { key: "weather", label: "Weather" },
  { key: "culture", label: "Pop culture" },
  { key: "local", label: "Local" },
];

export const SEEDS: MoneyStr[] = ["25000000", "50000000", "100000000", "250000000"];
/** Honesty bond drawn on 26. The contract has no endpoint that quotes it. */
export const BOND: MoneyStr = "20000000";
export const MIN_ANSWERS = 2;
export const MAX_ANSWERS = 32;

export interface DraftSettledBy {
  kind: "source" | "price_feed";
  url: string;
  symbol: string;
  op: ">" | "<";
  value: string;
}

export interface Draft {
  question: string;
  /** Local file uri (preview only) or a remote URL. */
  coverUrl: string | null;
  answers: "yes_no" | string[];
  category: CreateCategory | null;
  yesIf: string;
  settledBy: DraftSettledBy;
  tradingStops: string | null;
  resultBy: string | null;
  startingOddsPct: number;
  seed: MoneyStr;
  bond: MoneyStr;
  visibility: CreateMarketReq["visibility"];
  tagged: UserLite[];
}

const empty = (): Draft => ({
  question: "",
  coverUrl: null,
  answers: "yes_no",
  category: null,
  yesIf: "",
  settledBy: { kind: "source", url: "", symbol: "", op: ">", value: "" },
  tradingStops: null,
  resultBy: null,
  startingOddsPct: 50,
  seed: "100000000",
  bond: BOND,
  visibility: "crew",
  tagged: [],
});

interface Store extends Draft {
  set: (p: Partial<Draft>) => void;
  setSettledBy: (p: Partial<DraftSettledBy>) => void;
  toggleTag: (u: UserLite) => void;
  reset: () => void;
}

export const useDraft = create<Store>((set) => ({
  ...empty(),
  set: (p) => set(p),
  setSettledBy: (p) => set((s) => ({ settledBy: { ...s.settledBy, ...p } })),
  toggleTag: (u) => set((s) => ({ tagged: s.tagged.some((t) => t.id === u.id) ? s.tagged.filter((t) => t.id !== u.id) : [...s.tagged, u] })),
  reset: () => set(empty()),
}));

const labelsOf = (d: Draft) => (d.answers === "yes_no" ? [] : d.answers.map((a) => a.trim()).filter(Boolean));

export function questionValid(d: Draft): boolean {
  if (d.question.trim().length < 5 || !d.category) return false;
  if (d.answers === "yes_no") return true;
  const l = labelsOf(d);
  return l.length === d.answers.length && l.length >= MIN_ANSWERS && l.length <= MAX_ANSWERS && new Set(l.map((x) => x.toLowerCase())).size === l.length;
}

const isNumber = (s: string) => /^\d+(\.\d+)?$/.test(s.trim());
export const cleanUrl = (s: string) => {
  const t = s.trim();
  return /^https?:\/\//i.test(t) ? t : `https://${t}`;
};
const looksLikeLink = (s: string) => /^(https?:\/\/)?[^\s./]+\.[^\s]{2,}$/i.test(s.trim());

export function timesValid(d: Draft, now = Date.now()): boolean {
  if (!d.tradingStops || !d.resultBy) return false;
  const a = new Date(d.tradingStops).getTime();
  return a > now && new Date(d.resultBy).getTime() > a;
}

export function rulesValid(d: Draft): boolean {
  if (d.yesIf.trim().length < 5) return false;
  const s = d.settledBy;
  const by = s.kind === "source" ? looksLikeLink(s.url) : s.symbol.trim().length > 0 && isNumber(s.value);
  return by && timesValid(d);
}

export function moneyValid(d: Draft): boolean {
  return d.startingOddsPct >= 1 && d.startingOddsPct <= 99 && BigInt(d.seed) > 0n && (d.visibility !== "tagged" || d.tagged.length > 0);
}

/** `provisional` fills times that are not chosen yet (the step-1 "similar market" check). */
export function toReq(d: Draft, provisional = false): CreateMarketReq | null {
  let stops = d.tradingStops;
  let by = d.resultBy;
  if (!stops || !by) {
    if (!provisional) return null;
    const base = stops ? new Date(stops).getTime() : Date.now() + 7 * 86_400_000;
    stops = new Date(base).toISOString();
    by = new Date(base + 86_400_000).toISOString();
  }
  if (!d.category) return null;
  const s = d.settledBy;
  return {
    question: d.question.trim(),
    // Uploading a picked photo is not in the API contract; only a remote URL can be sent.
    coverUrl: d.coverUrl && /^https?:\/\//i.test(d.coverUrl) ? d.coverUrl : null,
    answers: d.answers === "yes_no" ? "yes_no" : labelsOf(d),
    category: d.category,
    yesIf: d.yesIf.trim(),
    settledBy: s.kind === "source" ? { kind: "source", url: s.url.trim() ? cleanUrl(s.url) : "" } : { kind: "price_feed", symbol: s.symbol.trim().toUpperCase(), op: s.op, value: s.value.trim() },
    tradingStops: stops,
    resultBy: by,
    startingOddsPct: Math.round(d.startingOddsPct),
    seed: d.seed,
    bond: d.bond,
    visibility: d.visibility,
    tagged: d.tagged.map((u) => u.id),
  };
}

/** "nchmf.gov.vn" for a source, "BTC above 120000" for a price feed. */
export function settledByLabel(d: Draft): string {
  const s = d.settledBy;
  if (s.kind === "price_feed") return `${s.symbol.trim().toUpperCase()} ${s.op === ">" ? "above" : "below"} ${s.value.trim()}`;
  return s.url.trim().replace(/^https?:\/\//i, "").replace(/^www\./i, "").split(/[/?#]/)[0] ?? "";
}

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
