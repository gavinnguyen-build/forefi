/**
 * pnpm demo:record — drive the demo flow in the Expo web app at 390×844 and record it (docs/DEMO_SCRIPT.md).
 *
 *   pnpm demo:seed --keep-markets && pnpm demo:run --replace     (in another terminal)
 *   pnpm demo:record
 *
 * Output: docs/media/demo-raw.webm (raw, for editing) and docs/media/NN-scene.png per scene.
 * Uses playwright-core with the system Chrome (CHROME_PATH to override). Reads ids from the local
 * dev DB (read-only) and the API as the demo user; it never trades on a real market: on Polymarket it
 * only opens the Buy sheet to show the real quote.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pg from "pg";
import { chromium, type Locator, type Page } from "playwright-core";
import { loadRootEnv, localDevDbUrl, refuseProduction, ROOT, sleep } from "./lib.js";

loadRootEnv();
refuseProduction();
const APP = process.env.DEMO_APP_URL ?? "http://localhost:8095";
const API = process.env.DEMO_API_URL ?? "http://localhost:8787/v1";
const HANDLE = (process.env.DEMO_USER_HANDLE?.trim() || "tun").toLowerCase();
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const MEDIA = resolve(ROOT, "docs/media");
const SETTLE_WAIT_MS = Number(process.env.DEMO_SETTLE_WAIT_SECONDS ?? "300") * 1000;

const db = new pg.Pool({ connectionString: localDevDbUrl(process.env.DATABASE_URL).toString(), max: 2 });
const one = async <T>(sql: string, params: unknown[] = []): Promise<T | undefined> => (await db.query(sql, params)).rows[0] as T | undefined;

async function api<T>(path: string): Promise<T> {
  const r = await fetch(`${API}${path}`, { headers: { authorization: `Bearer dev:${HANDLE}` } });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return (await r.json()) as T;
}

const notes: string[] = [];
let n = 0;
async function shot(page: Page, name: string): Promise<void> {
  n++;
  const file = join(MEDIA, `${String(n).padStart(2, "0")}-${name}.png`);
  await page.screenshot({ path: file });
  console.log(`  📸 ${file.replace(`${ROOT}/`, "")}`);
}
async function settle(page: Page, ms = 1_500): Promise<void> {
  await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
  await page.waitForTimeout(ms);
}
async function go(page: Page, path: string, ms = 2_000): Promise<void> {
  await page.goto(`${APP}${path}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  await settle(page, ms);
}
async function tryTap(l: Locator, what: string, timeout = 8_000): Promise<boolean> {
  try {
    await l.first().waitFor({ state: "visible", timeout });
    await l.first().scrollIntoViewIfNeeded();
    await l.first().click();
    return true;
  } catch {
    notes.push(`could not tap: ${what}`);
    console.log(`  ! could not tap: ${what}`);
    return false;
  }
}
/** Drags the knob of "Slide to buy …" to the end (the SlideToConfirm gesture). */
async function slide(page: Page): Promise<boolean> {
  const bar = page.getByRole("button", { name: /^Slide to buy/ }).first();
  try {
    await bar.waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForFunction(() => {
      const el = [...document.querySelectorAll('[role="button"]')].find((e) => (e.getAttribute("aria-label") ?? "").startsWith("Slide to buy"));
      return !!el && el.getAttribute("aria-disabled") !== "true";
    }, null, { timeout: 15_000 });
    const box = (await bar.boundingBox())!;
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + 30, y);
    await page.mouse.down();
    for (let i = 1; i <= 20; i++) await page.mouse.move(box.x + 30 + ((box.width - 40) * i) / 20, y, { steps: 2 });
    await page.mouse.up();
    return true;
  } catch (e) {
    notes.push(`slide to buy failed: ${(e as Error).message.split("\n")[0]}`);
    return false;
  }
}

async function main(): Promise<void> {
  mkdirSync(MEDIA, { recursive: true });
  for (const f of readdirSync(MEDIA)) if (/^\d\d-.*\.png$/.test(f)) rmSync(join(MEDIA, f));
  if (!existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME} (set CHROME_PATH)`);

  // Ids the flow needs (read-only).
  const crew = await one<{ market_id: string; event_id: string; status: string }>(
    `select m.id as market_id, m.event_id, m.status from markets m where m.venue_market_id = 'demo:crew:half'`,
  );
  if (!crew) throw new Error("demo crew market missing: run pnpm demo:seed first");
  if (crew.status !== "open") throw new Error("the demo crew market already settled: run pnpm demo:seed --keep-markets again, then record");
  const poly = await one<{ market_id: string; event_id: string }>(
    `select m.id as market_id, e.id as event_id from markets m join events e on e.id = m.event_id
      where e.venue_id = 'jupiter' and e.provider = 'polymarket' and e.status = 'open' and m.status = 'open' and not e.is_multi
        and e.close_time > now() + interval '2 days' and m.yes_price_micros between 250000 and 750000
      order by e.volume_24h_micros desc limit 1`,
  );
  const world = await one<{ market_id: string; event_id: string }>(
    `select m.id as market_id, e.id as event_id from markets m join events e on e.id = m.event_id
      where e.venue_id = 'world' and coalesce(e.meta->>'demo','') = 'true' and e.status = 'open' and m.status = 'open'
        and m.yes_price_micros between 150000 and 850000 order by e.volume_24h_micros desc limit 1`,
  );

  const videoDir = mkdtempSync(join(tmpdir(), "forefi-rec-"));
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, recordVideo: { dir: videoDir, size: { width: 390, height: 844 } } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => notes.push(`pageerror: ${e.message.slice(0, 160)}`));

  console.log("Scene 1 — sign in, balance");
  await go(page, "/");
  await page.evaluate(() => localStorage.clear());
  await go(page, "/sign-in");
  await shot(page, "sign-in");
  await tryTap(page.getByRole("button", { name: /Continue with Google/ }), "Continue with Google");
  await page.waitForURL((u) => !u.pathname.includes("sign-in"), { timeout: 20_000 }).catch(() => {});
  // The dev build signs in with EXPO_PUBLIC_DEV_HANDLE (pnpm demo:run sets it to the demo user). If the web
  // server was started without it, switch the stored dev handle to the demo user.
  await page.evaluate((h) => localStorage.setItem("forefi.dev.handle", h), HANDLE);
  await go(page, "/");
  await settle(page, 2_500);
  await shot(page, "feed-balance");

  console.log("Scene 2 — a crew friend just entered → Copy (demo path)");
  const copy = page.getByRole("button", { name: /^Copy (YES|NO)$/ });
  if (await tryTap(copy, "Copy on the feed", 15_000)) {
    await settle(page, 2_000);
    await tryTap(page.getByRole("button", { name: "$10" }), "$10 chip");
    await page.getByText(/You get/).first().waitFor({ timeout: 10_000 }).catch(() => {});
    await settle(page, 1_500);
    await shot(page, "copy-sheet");
    if (await slide(page)) {
      await page.waitForURL(/\/order\//, { timeout: 20_000 }).catch(() => {});
      await settle(page, 3_000);
      await shot(page, "copy-filled");
    }
  }

  console.log("Scene 3 — Explore: Polymarket (real quote), World (demo), Quick rounds");
  await go(page, "/explore", 3_000);
  await shot(page, "explore");
  await page.mouse.wheel(0, 700);
  await settle(page, 1_000);
  await shot(page, "explore-more");
  if (poly) {
    await go(page, `/event/${poly.event_id}`, 3_000);
    await shot(page, "polymarket-event");
    await go(page, `/trade?marketId=${poly.market_id}&outcome=yes`, 2_000);
    await tryTap(page.getByRole("button", { name: "$25" }), "$25 chip");
    await page.getByText(/You get [\d,.]+ shares/).first().waitFor({ timeout: 15_000 }).catch(() => notes.push("Polymarket quote did not arrive"));
    await settle(page, 1_500);
    await shot(page, "polymarket-real-quote");
  } else notes.push("no open Polymarket market found");
  if (world) {
    await go(page, `/event/${world.event_id}`, 2_500);
    await shot(page, "world-demo-event");
    await go(page, `/trade?marketId=${world.market_id}&outcome=yes`, 2_000);
    await tryTap(page.getByRole("button", { name: "$10" }), "$10 chip (World)");
    await settle(page, 1_500);
    await shot(page, "world-demo-buy");
    if (await slide(page)) {
      await page.waitForURL(/\/order\//, { timeout: 20_000 }).catch(() => {});
      await settle(page, 2_500);
      await shot(page, "world-demo-filled");
    }
  } else notes.push("no World (demo) market indexed: World scene skipped");

  console.log("Scene 4 — open a crew market (3 steps), a friend trades, resolve → You called it!");
  await go(page, "/create", 2_500);
  await shot(page, "create-1-data");
  // Best effort through the real create form: pick the first price feed and a level.
  if (await tryTap(page.getByRole("radio", { name: /^Bitcoin/ }), "price feed", 6_000)) {
    await page.getByPlaceholder(/Price in/).first().fill("150000").catch(() => notes.push("could not type the price level"));
    if (await tryTap(page.getByRole("button", { name: /^Price at/ }), "Price at")) {
      await settle(page, 800);
      await tryTap(page.getByRole("button", { name: "Later" }), "Later");
      await tryTap(page.getByRole("button", { name: "Done" }), "Done (time)");
    }
    await settle(page, 800);
    await shot(page, "create-1-filled");
    // Steps 2 and 3 use the real preview from the API. The recording stops at Review: submitting a real
    // pm-AMM market needs a funded wallet and an on-device signature.
    if (await tryTap(page.getByRole("button", { name: "Next" }), "Next (step 1)")) {
      await page.waitForURL(/create\/rules/, { timeout: 15_000 }).catch(() => {});
      await settle(page, 1_500);
      await shot(page, "create-2-rules");
      if (await tryTap(page.getByRole("button", { name: "Next" }), "Next (step 2)")) {
        await settle(page, 1_500);
        await shot(page, "create-3-money");
        if (await tryTap(page.getByRole("button", { name: "Review" }), "Review")) {
          await settle(page, 2_000);
          await shot(page, "create-review");
        }
      }
    }
  }
  await go(page, `/event/${crew.event_id}`, 3_000);
  await shot(page, "crew-market");
  await go(page, `/event/${crew.event_id}/chat`, 2_500);
  await shot(page, "crew-chat");

  // Tun must hold the crew market (scene 2 copies Mai's YES there); otherwise buy it now on the demo path.
  const userId = (await api<{ id: string }>("/me")).id;
  const held = await one<{ shares: string }>("select shares::text from positions where user_id = $1 and market_id = $2 and outcome = 'yes' and shares > 0", [userId, crew.market_id]);
  if (!held && (await one<{ status: string }>("select status from markets where id = $1", [crew.market_id]))?.status === "open") {
    await go(page, `/trade?marketId=${crew.market_id}&outcome=yes`, 2_000);
    await tryTap(page.getByRole("button", { name: "$10" }), "$10 chip (crew)");
    await settle(page, 1_500);
    await shot(page, "crew-buy");
    if (await slide(page)) await settle(page, 2_500);
  }
  // The demo keeper settles the crew market when its accelerated clock ends (DEMO_TIME_SCALE).
  const t0 = Date.now();
  let settlementId: string | undefined;
  while (Date.now() - t0 < SETTLE_WAIT_MS) {
    settlementId = (await one<{ id: string }>("select id from settlements where user_id = $1 and market_id = $2 and won", [userId, crew.market_id]))?.id;
    if (settlementId) break;
    await sleep(3_000);
  }
  if (settlementId) {
    await go(page, "/notifications", 2_500);
    await shot(page, "notification-won");
    await go(page, `/settled/${settlementId}`, 3_000);
    await shot(page, "you-called-it");
    if (await tryTap(page.getByRole("button", { name: "Share the win" }), "Share the win")) {
      await settle(page, 2_500);
      await shot(page, "share-card");
    }
  } else notes.push(`the crew market did not settle within ${SETTLE_WAIT_MS / 1000}s (is pnpm demo:run up with DEMO_MODE?)`);

  console.log("Scene 5 — Portfolio + Wallet");
  await go(page, "/portfolio", 3_000);
  await shot(page, "portfolio");
  await go(page, "/wallet", 2_500);
  await shot(page, "wallet");

  console.log("Scene 6 — Coverage");
  await go(page, "/coverage", 3_000);
  await shot(page, "coverage");

  await page.close();
  await ctx.close();
  await browser.close();
  await db.end();
  const raw = readdirSync(videoDir).find((f) => f.endsWith(".webm"));
  if (raw) {
    const out = join(MEDIA, "demo-raw.webm");
    copyFileSync(join(videoDir, raw), out);
    console.log(`\n🎬 ${out.replace(`${ROOT}/`, "")} (${(statSync(out).size / 1e6).toFixed(1)} MB)`);
  }
  rmSync(videoDir, { recursive: true, force: true });
  if (notes.length) console.log(`\nNotes:\n${[...new Set(notes)].map((x) => `  - ${x}`).join("\n")}`);
}

main().catch(async (e) => {
  console.error(`demo record failed: ${e instanceof Error ? e.message : String(e)}`);
  await db.end().catch(() => {});
  process.exit(1);
});
