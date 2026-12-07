/**
 * Runs smoke 1 → 4 in order and stops at the first failure. Arguments are passed to every step
 * (so `--yes` or `--dry-run` applies to all). Prefer running the steps one by one the first time.
 */
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const steps = ["1-jupiter-polymarket.ts", "2-jupiter-forecast.ts", "3-pm-amm.ts", "4-one-tap-privy.ts"];
const args = process.argv.slice(2);
if (!args.includes("--yes") && !args.includes("--dry-run")) {
  console.error("refused: pass --yes (real money) or --dry-run");
  process.exit(2);
}
for (const s of steps) {
  const res = spawnSync(process.execPath, ["--import", "tsx", resolve(here, s), ...args], { stdio: "inherit", cwd: here });
  if (res.status !== 0) {
    console.error(`\nstopped: ${s} exited with ${res.status}`);
    process.exit(res.status ?? 1);
  }
}
console.log("\nall smoke steps passed");
