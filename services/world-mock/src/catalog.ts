/**
 * The demo catalogue: events written by Forefi for the local mock. None of
 * them is a real World listing, none carries an image (the app falls back to
 * its own category tiles), and every one is tagged demo once indexed.
 *
 * `hours` = simulated hours from the mock epoch until trading stops; the mock
 * clock runs DEMO_TIME_SCALE times faster than real time, so a 2 h market
 * resolves after 2 real minutes at scale 60.
 */

export type MockCategory = "sports" | "crypto" | "politics" | "culture" | "economics";

export interface AnswerTpl {
  code: string;
  label: string;
  /** Starting chance, 0–1 (normalised across answers of a mutually exclusive event). */
  p: number;
}

export interface EventTpl {
  code: string;
  series: string;
  category: MockCategory;
  tags: string[];
  title: string;
  subtitle: string;
  /** Simulated hours from the epoch until trading stops. */
  hours: number;
  /** Yes/No starting chance; ignored when `answers` is set. */
  p?: number;
  answers?: AnswerTpl[];
  /** Rule sentence with `{close}` (timestamp) and other `{key}` placeholders from `tokens`. */
  rule: string;
  tokens?: Record<string, string>;
  source: { name: string; url?: string };
  /** Simulated depth in whole dollars: how far a $ amount moves the price. */
  depthUsd: number;
  /** Daily volatility of the chance in logit units. */
  vol?: number;
  /** Dispute window after the result, simulated seconds (World: 0 for Up/Down, 300 or 1800 otherwise). */
  dispute?: number;
}

const yesNo = (title: string, x: Omit<EventTpl, "title" | "subtitle"> & { subtitle?: string }): EventTpl => ({ title, subtitle: x.subtitle ?? "", ...x });

const football = (code: string, home: string, away: string, hours: number, ph: number, pd: number, comp: string): EventTpl => ({
  code,
  series: "WXFOOT",
  category: "sports",
  tags: ["soccer", comp.toLowerCase().replace(/\s+/g, "-")],
  title: `${home} vs ${away}`,
  subtitle: comp,
  hours,
  answers: [
    { code: "H", label: home, p: ph },
    { code: "D", label: "Draw", p: pd },
    { code: "A", label: away, p: Math.max(0.05, 1 - ph - pd) },
  ],
  rule: "Resolves to the team that wins the match {match} in regular time, or Draw, as reported once the match ends after {close}.",
  tokens: { match: `${home} vs ${away}` },
  source: { name: "Official match report" },
  depthUsd: 40_000,
  vol: 0.6,
  dispute: 300,
});

const nba = (code: string, home: string, away: string, hours: number, p: number): EventTpl => ({
  code,
  series: "WXNBA",
  category: "sports",
  tags: ["basketball", "nba"],
  title: `${away} at ${home}`,
  subtitle: "NBA",
  hours,
  answers: [
    { code: "H", label: home, p },
    { code: "A", label: away, p: 1 - p },
  ],
  rule: "Resolves to the winner of {match}, including overtime, as reported once the game ends after {close}.",
  tokens: { match: `${away} at ${home}` },
  source: { name: "League box score" },
  depthUsd: 30_000,
  vol: 0.7,
  dispute: 300,
});

const esports = (code: string, a: string, b: string, hours: number, p: number, game: string): EventTpl => ({
  code,
  series: "WXESPORTS",
  category: "sports",
  tags: ["esports", game.toLowerCase().replace(/\s+/g, "-")],
  title: `${a} vs ${b}`,
  subtitle: game,
  hours,
  answers: [
    { code: "A", label: a, p },
    { code: "B", label: b, p: 1 - p },
  ],
  rule: "Resolves to the winner of the {game} series {match}, as shown by the tournament organiser after {close}.",
  tokens: { game, match: `${a} vs ${b}` },
  source: { name: "Tournament organiser results" },
  depthUsd: 12_000,
  vol: 0.8,
  dispute: 300,
});

/** Static events (rolling crypto dailies are generated on top: see dailyCrypto). */
export const CATALOG: EventTpl[] = [
  // ── football ──
  football("ARSCHE", "Arsenal", "Chelsea", 2, 0.47, 0.27, "Premier League"),
  football("LIVMCI", "Liverpool", "Man City", 6, 0.41, 0.26, "Premier League"),
  football("RMABAR", "Real Madrid", "Barcelona", 26, 0.44, 0.24, "La Liga"),
  football("BAYDOR", "Bayern", "Dortmund", 50, 0.58, 0.21, "Bundesliga"),
  football("INTJUV", "Inter", "Juventus", 74, 0.45, 0.3, "Serie A"),
  football("PSGOLM", "PSG", "Marseille", 98, 0.62, 0.2, "Ligue 1"),
  football("TOTNEW", "Tottenham", "Newcastle", 1, 0.39, 0.27, "Premier League"),
  yesNo("Will the league leader still be top on New Year's Day?", {
    code: "EPLTOP", series: "WXFOOTFUT", category: "sports", tags: ["soccer", "premier-league"], hours: 24 * 21, p: 0.64,
    rule: "Resolves Yes if the club top of the table on {close} is the same club that leads it today ({today}).", tokens: { today: "the demo start" },
    source: { name: "League table" }, depthUsd: 25_000, vol: 0.3, dispute: 1800,
  }),
  {
    code: "UCLWIN", series: "WXUCL", category: "sports", tags: ["soccer", "champions-league"], title: "Champions League winner", subtitle: "Outright",
    hours: 24 * 30, answers: [
      { code: "MCI", label: "Man City", p: 0.19 }, { code: "RMA", label: "Real Madrid", p: 0.17 }, { code: "ARS", label: "Arsenal", p: 0.14 },
      { code: "BAY", label: "Bayern", p: 0.12 }, { code: "PSG", label: "PSG", p: 0.1 }, { code: "OTH", label: "Any other club", p: 0.28 },
    ],
    rule: "Resolves to the club that wins the final. If the final has not been played by {close}, every answer resolves No.", source: { name: "Competition organiser" },
    depthUsd: 60_000, vol: 0.25, dispute: 1800,
  },
  // ── NBA ──
  nba("LALBOS", "Lakers", "Celtics", 3, 0.44),
  nba("GSWDEN", "Warriors", "Nuggets", 8, 0.47),
  nba("NYKMIA", "Knicks", "Heat", 27, 0.56),
  nba("OKCDAL", "Thunder", "Mavericks", 51, 0.61),
  nba("PHXMIL", "Suns", "Bucks", 0.5, 0.49),
  yesNo("Will any NBA player score 60+ points this week?", {
    code: "NBA60", series: "WXNBAPROP", category: "sports", tags: ["basketball", "nba"], hours: 24 * 7, p: 0.18,
    rule: "Resolves Yes if a player records 60 or more points in a regular-season game that ends before {close}.", source: { name: "League box scores" },
    depthUsd: 15_000, vol: 0.5, dispute: 1800,
  }),
  {
    code: "NBAMVP", series: "WXNBAMVP", category: "sports", tags: ["basketball", "nba"], title: "Who leads the MVP ladder at month end?", subtitle: "NBA",
    hours: 24 * 28, answers: [
      { code: "SGA", label: "Shai Gilgeous-Alexander", p: 0.34 }, { code: "JOK", label: "Nikola Jokić", p: 0.31 },
      { code: "GIA", label: "Giannis Antetokounmpo", p: 0.15 }, { code: "LUK", label: "Luka Dončić", p: 0.12 }, { code: "OTH", label: "Someone else", p: 0.08 },
    ],
    rule: "Resolves to the player first on the league's official MVP ladder published closest to {close}.", source: { name: "League MVP ladder" },
    depthUsd: 20_000, vol: 0.3, dispute: 1800,
  },
  // ── esports ──
  esports("NAVFAZ", "NAVI", "FaZe", 1.5, 0.52, "Counter-Strike 2"),
  esports("T1GEN", "T1", "Gen.G", 5, 0.48, "League of Legends"),
  esports("SPIGLD", "Team Spirit", "Gaimin Gladiators", 30, 0.55, "Dota 2"),
  esports("SENFNC", "Sentinels", "Fnatic", 54, 0.46, "Valorant"),
  // ── politics ──
  yesNo("Will the government pass its budget before the holiday recess?", {
    code: "BUDGET", series: "WXPOL", category: "politics", tags: ["policy"], hours: 24 * 12, p: 0.58,
    rule: "Resolves Yes if the budget bill is passed by the legislature and signed before {close}.", source: { name: "Official legislative record" },
    depthUsd: 30_000, vol: 0.35, dispute: 1800,
  }),
  yesNo("Will the central bank cut rates at its next meeting?", {
    code: "RATECUT", series: "WXECON", category: "economics", tags: ["rates", "central-bank"], hours: 24 * 9, p: 0.37,
    rule: "Resolves Yes if the policy rate announced at the first scheduled meeting before {close} is lower than today.", source: { name: "Central bank statement" },
    depthUsd: 50_000, vol: 0.4, dispute: 1800,
  }),
  yesNo("Will inflation print below 3% this month?", {
    code: "CPI3", series: "WXECON", category: "economics", tags: ["inflation"], hours: 24 * 5, p: 0.52,
    rule: "Resolves Yes if the headline year-on-year CPI published before {close} is below 3.0%.", source: { name: "National statistics office" },
    depthUsd: 25_000, vol: 0.45, dispute: 1800,
  }),
  {
    code: "SENATE", series: "WXPOL", category: "politics", tags: ["elections"], title: "Which party wins the special election?", subtitle: "Elections",
    hours: 24 * 14, answers: [
      { code: "BLUE", label: "Blue Party", p: 0.48 }, { code: "RED", label: "Red Party", p: 0.45 }, { code: "IND", label: "Independent", p: 0.07 },
    ],
    rule: "Resolves to the party of the candidate certified as winner. If no result is certified by {close}, every answer resolves No.", source: { name: "Election commission" },
    depthUsd: 45_000, vol: 0.35, dispute: 1800,
  },
  yesNo("Will the summit end with a joint statement?", {
    code: "SUMMIT", series: "WXPOL", category: "politics", tags: ["diplomacy"], hours: 36, p: 0.61,
    rule: "Resolves Yes if the attending leaders publish a joint statement before {close}.", source: { name: "Official summit communiqué" },
    depthUsd: 20_000, vol: 0.5, dispute: 1800,
  }),
  yesNo("Will the trade deal be signed this year?", {
    code: "TRADE", series: "WXPOL", category: "politics", tags: ["trade"], hours: 24 * 24, p: 0.29,
    rule: "Resolves Yes if both governments sign the agreement before {close}.", source: { name: "Government press releases" },
    depthUsd: 18_000, vol: 0.35, dispute: 1800,
  }),
  yesNo("Will approval of the prime minister rise in the next poll?", {
    code: "APPROVAL", series: "WXPOL", category: "politics", tags: ["polls"], hours: 10, p: 0.45,
    rule: "Resolves Yes if the next weekly tracking poll released before {close} shows a higher approval number than the previous one.", source: { name: "Weekly tracking poll" },
    depthUsd: 10_000, vol: 0.6, dispute: 1800,
  }),
  // ── culture ──
  {
    code: "GOTY", series: "WXCULT", category: "culture", tags: ["games", "awards"], title: "Game of the Year winner", subtitle: "Awards",
    hours: 24 * 4, answers: [
      { code: "A", label: "Hollow Crown", p: 0.38 }, { code: "B", label: "Starfall Drift", p: 0.27 }, { code: "C", label: "Ironvale", p: 0.2 }, { code: "D", label: "Another game", p: 0.15 },
    ],
    rule: "Resolves to the game named Game of the Year at the ceremony held before {close}.", source: { name: "Awards ceremony" },
    depthUsd: 15_000, vol: 0.4, dispute: 1800,
  },
  yesNo("Will the holiday blockbuster open above $150M?", {
    code: "BOXOFF", series: "WXCULT", category: "culture", tags: ["movies", "box-office"], hours: 60, p: 0.42,
    rule: "Resolves Yes if the reported domestic opening weekend gross published before {close} is above $150M.", source: { name: "Box office tracker" },
    depthUsd: 12_000, vol: 0.5, dispute: 1800,
  }),
  yesNo("Will the year's top streamed song be a debut single?", {
    code: "SONG", series: "WXCULT", category: "culture", tags: ["music"], hours: 24 * 18, p: 0.23,
    rule: "Resolves Yes if the most streamed song of the year, as published before {close}, is its artist's first single.", source: { name: "Streaming platform year-end chart" },
    depthUsd: 8_000, vol: 0.3, dispute: 1800,
  }),
  {
    code: "TIMEPOY", series: "WXCULT", category: "culture", tags: ["media"], title: "Person of the Year pick", subtitle: "Media",
    hours: 24 * 6, answers: [
      { code: "A", label: "A world leader", p: 0.35 }, { code: "B", label: "A tech founder", p: 0.3 }, { code: "C", label: "An athlete", p: 0.12 },
      { code: "D", label: "An artist", p: 0.13 }, { code: "E", label: "A group or idea", p: 0.1 },
    ],
    rule: "Resolves to the answer that describes the pick announced before {close}.", source: { name: "Magazine announcement" },
    depthUsd: 10_000, vol: 0.35, dispute: 1800,
  },
  yesNo("Will the season finale break the platform's viewing record?", {
    code: "FINALE", series: "WXCULT", category: "culture", tags: ["tv"], hours: 4, p: 0.33,
    rule: "Resolves Yes if the platform reports a new single-day viewing record for the finale before {close}.", source: { name: "Platform press release" },
    depthUsd: 6_000, vol: 0.7, dispute: 1800,
  }),
  // ── crypto (non-daily) ──
  yesNo("Will Bitcoin trade above $150k before the month ends?", {
    code: "BTC150", series: "WXCRYPTO", category: "crypto", tags: ["bitcoin"], hours: 24 * 23, p: 0.21,
    rule: "Resolves Yes if the BTC/USD reference price is at or above {strike} at any minute close before {close}.", tokens: { strike: "$150,000" },
    source: { name: "Reference price feed" }, depthUsd: 80_000, vol: 0.45, dispute: 0,
  }),
  yesNo("Will Ether flip $5k this week?", {
    code: "ETH5K", series: "WXCRYPTO", category: "crypto", tags: ["ethereum"], hours: 24 * 7, p: 0.27,
    rule: "Resolves Yes if the ETH/USD reference price is at or above {strike} at any minute close before {close}.", tokens: { strike: "$5,000" },
    source: { name: "Reference price feed" }, depthUsd: 50_000, vol: 0.55, dispute: 0,
  }),
  yesNo("Will SOL hit a new all-time high this month?", {
    code: "SOLATH", series: "WXCRYPTO", category: "crypto", tags: ["solana"], hours: 24 * 22, p: 0.34,
    rule: "Resolves Yes if the SOL/USD reference price exceeds its previous all-time high before {close}.", source: { name: "Reference price feed" },
    depthUsd: 45_000, vol: 0.5, dispute: 0,
  }),
  {
    code: "BTCRANGE", series: "WXCRYPTO", category: "crypto", tags: ["bitcoin"], title: "Bitcoin price at Friday's close", subtitle: "Range",
    hours: 24 * 4, answers: [
      { code: "LT100", label: "Under $100k", p: 0.18 }, { code: "100110", label: "$100k – $110k", p: 0.34 },
      { code: "110120", label: "$110k – $120k", p: 0.31 }, { code: "GT120", label: "Over $120k", p: 0.17 },
    ],
    rule: "Resolves to the range containing the BTC/USD reference price at {close}.", source: { name: "Reference price feed" },
    depthUsd: 40_000, vol: 0.5, dispute: 0,
  },
  yesNo("Will a spot SOL ETF see net inflows this week?", {
    code: "SOLETF", series: "WXCRYPTO", category: "crypto", tags: ["solana", "etf"], hours: 24 * 5, p: 0.66,
    rule: "Resolves Yes if the combined net flow reported for spot SOL ETFs for the week ending before {close} is positive.", source: { name: "Issuer flow reports" },
    depthUsd: 20_000, vol: 0.4, dispute: 1800,
  }),
  yesNo("Will total stablecoin supply grow this week?", {
    code: "STABLE", series: "WXCRYPTO", category: "crypto", tags: ["stablecoins"], hours: 24 * 6, p: 0.71,
    rule: "Resolves Yes if the published total stablecoin supply at {close} is higher than at the start of the week.", source: { name: "Public supply dashboard" },
    depthUsd: 15_000, vol: 0.3, dispute: 1800,
  }),
  yesNo("Will Bitcoin dominance end the week above 60%?", {
    code: "BTCDOM", series: "WXCRYPTO", category: "crypto", tags: ["bitcoin"], hours: 24 * 3, p: 0.48,
    rule: "Resolves Yes if Bitcoin's share of total crypto market cap is above 60% at {close}.", source: { name: "Public market-cap dashboard" },
    depthUsd: 18_000, vol: 0.5, dispute: 1800,
  }),
];

/** Up/Down dailies rolled every simulated UTC day for these assets. */
export const DAILY_ASSETS = [
  { code: "BTC", name: "Bitcoin", depthUsd: 90_000 },
  { code: "ETH", name: "Ether", depthUsd: 60_000 },
  { code: "SOL", name: "SOL", depthUsd: 50_000 },
] as const;

/** Rolling dailies kept listed: yesterday (settled), today (trading) and tomorrow (trading). */
export const DAILY_OFFSETS = [-1, 0, 1] as const;
