/** Asset prices for display (decimal strings from the API; never money math). */
/** "59.71234" → "59.71" (two decimals; four under $10). Display only. */
export function shortPrice(p: string): string {
  const [w = "0", f = ""] = p.split(".");
  const dp = w.replace("-", "").length === 1 ? 4 : 2;
  const frac = f.slice(0, dp).replace(/0+$/, "");
  const whole = w.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return frac ? `${whole}.${frac.padEnd(Math.min(2, dp), "0")}` : whole;
}
