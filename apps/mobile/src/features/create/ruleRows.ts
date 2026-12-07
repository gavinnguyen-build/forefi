/** What a crew market's rule says, as a few rows people care about (create step 2 and the market page).
 *  The full rule text stays behind "Full rules". Times are in the device's time zone. */
import type { CrewSettledBy } from "@forefi/shared-types";
import { dayTime } from "../../lib/format";

export interface RuleRow {
  label: string;
  value: string;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ECON: Record<string, string> = { DFEDTARU: "Fed rate top", CPIAUCSL: "US inflation", UNRATE: "US unemployment" };
const word = (op: string | null | undefined) => (op === "<" ? "below" : "above");
/** "2026-12-09" → "Dec 9" (a calendar day, no time zone shift). */
const ymd = (s: string) => {
  const [, m, d] = s.split("-").map(Number);
  return m && d ? `${MONTHS[m - 1]} ${d}` : s;
};
/** Price feeds: "SOL" → "SOL above $59.54"; FX pairs ("EUR/USD", "USD/JPY") keep the pair and get no "$", as the question. */
function priceLevel(symbol: string, value: string): { who: string; level: string } {
  const fx = symbol.includes("/");
  return { who: symbol, level: fx ? value : `$${value}` };
}

export function ruleRows(sb: CrewSettledBy | null | undefined, times: { tradingStops: string; resultBy?: string | null }, fallbackSource?: string | null): RuleRow[] {
  const stops: RuleRow = { label: "Trading stops", value: dayTime(times.tradingStops) };
  const settles: RuleRow = { label: "Settles", value: times.resultBy ? `Automatically · by ${dayTime(times.resultBy)}` : "Automatically" };
  if (!sb) return [...(fallbackSource ? [{ label: "Source", value: fallbackSource }] : []), stops];
  switch (sb.kind) {
    case "price_feed": {
      const { who, level } = priceLevel(sb.symbol, sb.value);
      return [{ label: "Yes if", value: `${who} ${word(sb.op)} ${level}` }, { label: "Checked at", value: dayTime(sb.at ?? times.tradingStops) }, { label: "Source", value: "Pyth price" }, stops, settles];
    }
    case "weather": {
      const yes = sb.metric === "rain" ? "Any rain (0.1 mm or more)" : sb.metric === "temp_max" ? `Max temp ${word(sb.op)} ${sb.value}°C` : `Rainfall ${word(sb.op)} ${sb.value} mm`;
      return [{ label: "Yes if", value: yes }, { label: "Day", value: `${ymd(sb.date)} in ${sb.place.name}` }, { label: "Source", value: "Open-Meteo weather" }, stops, settles];
    }
    case "econ":
      return [{ label: "Yes if", value: `${ECON[sb.seriesId] ?? sb.seriesId} ${word(sb.op)} ${sb.value}` }, { label: "Source", value: "FRED (St. Louis Fed)" }, stops, settles];
    case "sports": {
      const yes = sb.pick === "home" ? `${sb.home} win` : sb.pick === "away" ? `${sb.away} win` : sb.pick === "draw" ? "It's a draw" : "One answer per result";
      return [{ label: sb.pick === "match" ? "Answers" : "Yes if", value: yes }, { label: "Kick-off", value: dayTime(sb.kickoff) }, { label: "Source", value: "Official final result" }, stops, settles];
    }
  }
}
