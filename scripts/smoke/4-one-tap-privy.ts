/**
 * Smoke 4 — one-tap through the Privy session signer, with a limit policy.
 *
 *   pnpm --filter @forefi/smoke smoke:4 -- --yes [--usd 5] [--per-trade 10] [--per-day 20] [--market <jupiter markets.id>] [--policy-cap-usd <n>]
 *   pnpm --filter @forefi/smoke smoke:4 -- --dry-run
 *
 * Setup (docs/venues/privy.md): the developer's OWN Privy test user has an embedded Solana wallet with
 * Forefi's key quorum added as a signer (addSigners) and PRIVY_SIGNER_POLICY_ID attached; the wallet holds
 * ≥ $15 USDC + a little SOL. The executor runs with ONE_TAP_REAL_MONEY=true, PRIVY_APP_ID / _SECRET /
 * PRIVY_AUTHORIZATION_PRIVATE_KEY, and WITHOUT a dev signer for that wallet. No user key exists here at all.
 *
 * Pass =
 *  a. the policy exists and is default-deny with a program allowlist (read back from Privy);
 *  b. an order inside the grant is signed by the session signer (signedBy = session) and fills;
 *  c. an order above the per-trade limit is NOT backend-signed: it goes to NEEDS_SIGNATURE (limit_exceeded);
 *  d. (with --policy-cap-usd) an order inside our limit but above the Privy policy's transfer cap is refused
 *     by Privy and falls back to NEEDS_SIGNATURE (reason "privy: …").
 * Unsigned orders from c/d are left to expire (needsSignatureTtl); nothing is sent for them.
 */
import { db, ensureUser, env, Executor, fmtUsd, guarded, main, preflight, Run, sleep, SmokeError, type TestWallet, usdArg, type WireOrder, trade } from "./lib.js";

const NEEDED = [
  { name: "EXECUTOR_URL" },
  { name: "INTERNAL_KEY" },
  { name: "DATABASE_URL" },
  { name: "SOLANA_RPC_URL" },
  { name: "JUPITER_API_KEY", aliases: ["JUP_API_KEY"] },
  { name: "PRIVY_APP_ID" },
  { name: "PRIVY_APP_SECRET" },
  { name: "PRIVY_CLIENT_ID", dryRunOptional: true },
  { name: "PRIVY_SIGNER_KEY_QUORUM_ID", dryRunOptional: true },
  { name: "PRIVY_SIGNER_POLICY_ID" },
  { name: "SMOKE_PRIVY_WALLET_ID" },
  { name: "SMOKE_PRIVY_WALLET_ADDRESS" },
];

/** GET /v1/policies/:id (Basic auth app id:secret). Shape per docs/venues/privy.md; UNVERIFIED until run. */
async function readPolicy(id: string): Promise<{ rules?: { name?: string; method?: string; action?: string; conditions?: { field_source?: string; field?: string; operator?: string; value?: unknown }[] }[]; chain_type?: string }> {
  const appId = env("PRIVY_APP_ID")!;
  const secret = env("PRIVY_APP_SECRET")!;
  const res = await fetch(`https://api.privy.io/v1/policies/${encodeURIComponent(id)}`, {
    headers: { authorization: `Basic ${Buffer.from(`${appId}:${secret}`).toString("base64")}`, "privy-app-id": appId },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Privy GET /v1/policies → ${res.status}`);
  return (await res.json()) as Awaited<ReturnType<typeof readPolicy>>;
}

async function placeUnsigned(ex: Executor, userId: string, marketId: string, usd: bigint, tag: string): Promise<WireOrder> {
  const quote = await ex.call<{ id: string }>("POST", "/internal/quote", { userId, marketId, outcome: "yes", side: "buy", usd: usd.toString() });
  let o = await ex.call<WireOrder>("POST", "/internal/orders", { userId, quoteId: quote.id, idempotencyKey: `smoke-4-${tag}-${Date.now()}`, acceptPrice: true });
  for (let i = 0; i < 15 && !["NEEDS_SIGNATURE", "RECONCILED", "FAILED", "REFUNDED"].includes(o.state); i++) {
    await sleep(2_000);
    o = await ex.call<WireOrder>("GET", `/internal/orders/${o.id}?userId=${userId}`);
  }
  return o;
}

void main(async (a) => {
  preflight(a, "4 — one-tap via the Privy session signer", NEEDED);
  const usd = usdArg(a, "usd", "SMOKE_ONE_TAP_USD", "5", 25n);
  const perTrade = usdArg(a, "per-trade", "SMOKE_ONE_TAP_PER_TRADE_USD", "10", 50n);
  const perDay = usdArg(a, "per-day", "SMOKE_ONE_TAP_PER_DAY_USD", "20", 100n);
  if (usd > perTrade) throw new SmokeError("--usd must be inside --per-trade");
  const address = env("SMOKE_PRIVY_WALLET_ADDRESS") ?? a.opts.get("wallet-address");
  if (!address) throw new SmokeError("SMOKE_PRIVY_WALLET_ADDRESS is required");
  // The Privy wallet has no local key: anything that would need the device fails loudly instead of being signed here.
  const w: TestWallet = { label: "Privy wallet", address, keypair: null };
  const pool = db();
  const r = new Run("4-one-tap-privy", a);
  try {
    return await guarded(r, async () => {
      const ex = Executor.fromEnv();
      await r.step("a. Privy policy is attached and default-deny with a program allowlist", async (rec) => {
        const id = env("PRIVY_SIGNER_POLICY_ID");
        if (!id || !env("PRIVY_APP_ID") || !env("PRIVY_APP_SECRET")) {
          if (a.dryRun) return void (rec.detail.skipped = "Privy credentials not set");
          throw new Error("Privy credentials not set");
        }
        const p = await readPolicy(id);
        const rules = p.rules ?? [];
        const allowsPrograms = rules.some((x) => x.action === "ALLOW" && (x.conditions ?? []).some((c) => c.field === "programId" && (c.operator === "in" || c.operator === "eq")));
        const allowsEverything = rules.some((x) => x.action === "ALLOW" && (x.conditions ?? []).length === 0);
        const allowsExport = rules.some((x) => x.action === "ALLOW" && x.method === "exportPrivateKey");
        rec.detail.policy = { chain: p.chain_type, rules: rules.map((x) => ({ name: x.name, method: x.method, action: x.action, conditions: (x.conditions ?? []).length })) };
        if (p.chain_type && p.chain_type !== "solana") throw new Error(`policy chain_type is ${p.chain_type}`);
        if (!allowsPrograms) throw new Error("policy has no programId allowlist rule");
        if (allowsEverything) throw new Error("policy has an ALLOW rule without conditions (not default-deny)");
        if (allowsExport) throw new Error("policy allows exportPrivateKey");
      });

      const userId = await r.step("executor runs one-tap with real money; smoke user + grant", async (rec) => {
        const h = await ex.health();
        rec.detail.health = h;
        const signers = (h.signers as string[] | undefined) ?? [];
        if (!a.dryRun) {
          if (h.oneTapRealMoney !== true) throw new Error("executor has ONE_TAP_REAL_MONEY off — start it with ONE_TAP_REAL_MONEY=true for this step only");
          if (!signers.includes("privy")) throw new Error(`executor has no privy signer (signers: ${signers.join(", ") || "none"})`);
        }
        const id = await ensureUser(pool, w, { privyWalletId: env("SMOKE_PRIVY_WALLET_ID") ?? "dry-run" });
        if (!a.dryRun) {
          await pool.query("update session_grants set revoked_at = now() where user_id = $1 and revoked_at is null", [id]);
          await pool.query("insert into session_grants (user_id, signer_id, per_trade_micros, per_day_micros, expires_at) values ($1, $2, $3, $4, now() + interval '1 hour')", [
            id,
            env("PRIVY_SIGNER_KEY_QUORUM_ID") ?? "smoke",
            perTrade.toString(),
            perDay.toString(),
          ]);
        }
        Object.assign(rec.detail, { userId: id, perTrade, perDay });
        return id;
      });

      const marketId = await r.step("pick a Jupiter market", async (rec) => {
        const given = a.opts.get("market");
        if (given) return (rec.detail.marketId = given);
        const m = await pool.query<{ id: string }>("select id from markets where venue_id = 'jupiter' and status = 'open' and (close_time is null or close_time > now() + interval '1 day') order by volume_micros desc limit 1");
        if (!m.rows[0]) throw new Error("no open Jupiter market in the DB");
        return (rec.detail.marketId = m.rows[0].id);
      });

      if (a.dryRun) {
        await r.step("dry run: executor quote for the in-limit order (nothing is created or signed)", async (rec) => {
          rec.detail.quote = await ex.call("POST", "/internal/quote", { userId, marketId, outcome: "yes", side: "buy", usd: usd.toString() });
        });
        return;
      }

      await r.step(`b. ${fmtUsd(usd)} buy inside the grant is signed by the session signer`, async (rec) => {
        const { order } = await trade(r, rec, ex, w, userId, { marketId, outcome: "yes", side: "buy", usd });
        const signedBy = (order.quote as { signedBy?: string } | undefined)?.signedBy;
        if (signedBy !== "session") throw new Error(`order was signed by ${signedBy ?? "?"}, expected the session signer`);
      });

      await r.step(`c. a buy above the per-trade limit (${fmtUsd(perTrade + 1_000_000n)}) is not backend-signed`, async (rec) => {
        const o = await placeUnsigned(ex, userId, marketId, perTrade + 1_000_000n, "over-limit");
        const reason = (o.quote as { needsSignatureReason?: string } | undefined)?.needsSignatureReason ?? "";
        Object.assign(rec.detail, { order: o.id, state: o.state, reason, signatures: o.legs.map((l) => l.signature) });
        if (o.state !== "NEEDS_SIGNATURE" || !reason.startsWith("limit_exceeded")) throw new Error(`expected NEEDS_SIGNATURE / limit_exceeded, got ${o.state} / ${reason}`);
        if (o.legs.some((l) => l.signature)) throw new Error("a signature exists for the over-limit order");
      });

      const capRaw = a.opts.get("policy-cap-usd");
      if (!capRaw) {
        await r.step("d. Privy policy cap (skipped: pass --policy-cap-usd if the policy caps transfers)", async (rec) => void (rec.detail.skipped = true));
        return;
      }
      await r.step(`d. a buy above the Privy policy cap ($${capRaw}) is refused by Privy and falls back to the device`, async (rec) => {
        const cap = usdArg(a, "policy-cap-usd", "_", "0", 50n);
        const amount = cap + 1_000_000n;
        if (amount > perTrade) throw new Error("--policy-cap-usd must be below --per-trade − $1 so only Privy can refuse it");
        const o = await placeUnsigned(ex, userId, marketId, amount, "over-policy");
        const reason = (o.quote as { needsSignatureReason?: string } | undefined)?.needsSignatureReason ?? "";
        Object.assign(rec.detail, { order: o.id, state: o.state, reason });
        if (o.state !== "NEEDS_SIGNATURE" || !reason.includes("privy")) throw new Error(`expected NEEDS_SIGNATURE from a Privy refusal, got ${o.state} / ${reason}`);
      });
    });
  } finally {
    await pool.end();
  }
});
