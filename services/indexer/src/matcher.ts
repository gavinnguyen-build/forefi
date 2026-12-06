import { type Db, withTx } from "./db.js";
import { errMsg, type Logger, silentLogger } from "./log.js";

/**
 * Matcher scaffold (SPEC §9).
 *   1. SQL candidates: two open markets on different venues, same category,
 *      close time within ±48h, overlapping title lexemes (tsvector, Jaccard).
 *   2. An LLM reads both sets of resolution rules → same | different | unsure.
 *   3. `same` with score ≥ 0.9 → verified_by = 'auto'; everything else stays
 *      NULL (admin queue). `different` pairs are not grouped at all.
 * Without an LLM nothing is grouped: title similarity alone never groups two
 * markets (CLAUDE.md #7).
 */
export type Verdict = "same" | "different" | "unsure";

export interface MatchSide {
  marketId: string;
  venue: string;
  title: string;
  rules: string | null;
  source: string | null;
  closeTime: Date | null;
  category: string;
  groupId: string | null;
}

export interface Candidate {
  a: MatchSide;
  b: MatchSide;
  similarity: number;
}

export interface LlmVerdict {
  verdict: Verdict;
  /** 0..1 confidence that both markets resolve identically. */
  score: number;
  reason: string;
}

export interface MatchLlm {
  judge(a: MatchSide, b: MatchSide): Promise<LlmVerdict>;
}

export const AUTO_VERIFY_SCORE = 0.9;

interface CandRow {
  a_id: string; a_venue: string; a_title: string; a_rules: string | null; a_source: string | null; a_close: Date | null; a_cat: string; a_group: string | null;
  b_id: string; b_venue: string; b_title: string; b_rules: string | null; b_source: string | null; b_close: Date | null; b_cat: string; b_group: string | null;
  sim: number;
}

/** Candidate pairs, best title overlap first. At most one side may already be in a group. */
export async function findCandidates(db: Db, opts: { minSimilarity?: number; limit?: number } = {}): Promise<Candidate[]> {
  const r = await db.query<CandRow>(
    `with c as (
       select m.id, m.venue_id,
              case when e.is_multi then e.title || ' — ' || m.title else e.title end as title,
              coalesce(m.resolution_rules, e.rules) as rules,
              coalesce(m.resolution_source, e.resolution_source) as source,
              coalesce(m.close_time, e.close_time) as close_time,
              e.category,
              tsvector_to_array(to_tsvector('english',
                e.title || case when e.is_multi then ' ' || m.title else '' end)) as lex,
              g.group_id
         from markets m
         join events e on e.id = m.event_id
         join venues v on v.id = m.venue_id and v.enabled
         left join market_group_members g on g.market_id = m.id
        where m.status = 'open'
     )
     select a.id as a_id, a.venue_id as a_venue, a.title as a_title, a.rules as a_rules, a.source as a_source,
            a.close_time as a_close, a.category as a_cat, a.group_id as a_group,
            b.id as b_id, b.venue_id as b_venue, b.title as b_title, b.rules as b_rules, b.source as b_source,
            b.close_time as b_close, b.category as b_cat, b.group_id as b_group,
            i.inter / nullif(cardinality(a.lex) + cardinality(b.lex) - i.inter, 0) as sim
       from c a
       join c b on a.venue_id < b.venue_id
               and a.category = b.category
               and a.close_time is not null and b.close_time is not null
               and b.close_time between a.close_time - interval '48 hours' and a.close_time + interval '48 hours'
               and a.lex && b.lex
      cross join lateral (select count(*)::float8 as inter from unnest(a.lex) x where x = any(b.lex)) i
      where (a.group_id is null or b.group_id is null)
        and i.inter / nullif(cardinality(a.lex) + cardinality(b.lex) - i.inter, 0) >= $1
      order by sim desc, a.id, b.id
      limit $2`,
    [opts.minSimilarity ?? 0.3, opts.limit ?? 50],
  );
  return r.rows.map((x) => ({
    a: { marketId: x.a_id, venue: x.a_venue, title: x.a_title, rules: x.a_rules, source: x.a_source, closeTime: x.a_close, category: x.a_cat, groupId: x.a_group },
    b: { marketId: x.b_id, venue: x.b_venue, title: x.b_title, rules: x.b_rules, source: x.b_source, closeTime: x.b_close, category: x.b_cat, groupId: x.b_group },
    similarity: x.sim,
  }));
}

/**
 * Writes one judged pair. Members are only auto-verified when the verdict is
 * `same`, the score is ≥ 0.9, both sides have resolution rules to compare, and
 * (when joining an existing group) the anchor itself is a verified `same`.
 */
export async function recordVerdict(db: Db, c: Candidate, v: LlmVerdict): Promise<{ groupId: string | null; verified: boolean }> {
  if (v.verdict === "different") return { groupId: null, verified: false };
  const hasRules = Boolean(c.a.rules?.trim()) && Boolean(c.b.rules?.trim());
  const verdict: Verdict = v.verdict === "same" && !hasRules ? "unsure" : v.verdict;
  const score = Math.max(0, Math.min(1, v.score));
  let auto = verdict === "same" && score >= AUTO_VERIFY_SCORE;

  return withTx(db, async (tx) => {
    const [first, second] = [c.a.marketId, c.b.marketId].sort();
    await tx.query("select pg_advisory_xact_lock(hashtext($1)), pg_advisory_xact_lock(hashtext($2))", [`mg:${first}`, `mg:${second}`]);
    const cur = await tx.query<{ market_id: string; group_id: string; verdict: string; verified_by: string | null }>(
      "select market_id, group_id, verdict, verified_by from market_group_members where market_id = any($1::uuid[])",
      [[c.a.marketId, c.b.marketId]],
    );
    const inA = cur.rows.find((x) => x.market_id === c.a.marketId);
    const inB = cur.rows.find((x) => x.market_id === c.b.marketId);
    if (inA && inB) return { groupId: null, verified: false };

    const anchor = inA ?? inB;
    let groupId: string;
    const add: string[] = [];
    if (anchor) {
      groupId = anchor.group_id;
      if (!(anchor.verdict === "same" && anchor.verified_by !== null)) auto = false;
      add.push(inA ? c.b.marketId : c.a.marketId);
    } else {
      const g = await tx.query<{ id: string }>(
        "insert into market_groups (canonical_title, category, close_time) values ($1, $2, $3) returning id",
        [c.a.title, c.a.category, c.a.closeTime],
      );
      groupId = g.rows[0]!.id;
      add.push(c.a.marketId, c.b.marketId);
    }
    for (const marketId of add) {
      await tx.query(
        `insert into market_group_members (group_id, market_id, match_score, verdict, reason, verified_by)
         values ($1, $2, $3, $4, $5, $6) on conflict (market_id) do nothing`,
        [groupId, marketId, score, verdict, v.reason.slice(0, 2000), auto ? "auto" : null],
      );
    }
    return { groupId, verified: auto };
  });
}

export interface MatcherRun {
  skipped: boolean;
  candidates: number;
  judged: number;
  grouped: number;
  autoVerified: number;
}

export class Matcher {
  /** Pairs the LLM called `different`; not asked again while this process lives. */
  private readonly rejected = new Set<string>();

  constructor(
    private readonly db: Db,
    private readonly llm: MatchLlm | null,
    private readonly opts: { minSimilarity?: number; batch?: number; log?: Logger } = {},
  ) {}

  async run(): Promise<MatcherRun> {
    const out: MatcherRun = { skipped: false, candidates: 0, judged: 0, grouped: 0, autoVerified: 0 };
    const log = this.opts.log ?? silentLogger;
    if (!this.llm) {
      // No LLM → no verdict → no grouping. Never fall back to title similarity.
      return { ...out, skipped: true };
    }
    const batch = this.opts.batch ?? 20;
    const cands = (await findCandidates(this.db, { minSimilarity: this.opts.minSimilarity, limit: batch + this.rejected.size }))
      .filter((c) => !this.rejected.has(`${c.a.marketId}|${c.b.marketId}`))
      .slice(0, batch);
    out.candidates = cands.length;
    for (const c of cands) {
      let v: LlmVerdict;
      try {
        v = await this.llm.judge(c.a, c.b);
      } catch (e) {
        log.warn("matcher LLM call failed; pair left unjudged", { error: errMsg(e) });
        continue;
      }
      out.judged++;
      if (v.verdict === "different") {
        this.rejected.add(`${c.a.marketId}|${c.b.marketId}`);
        continue;
      }
      const r = await recordVerdict(this.db, c, v);
      if (r.groupId) out.grouped++;
      if (r.verified) out.autoVerified++;
    }
    log.info("matcher run", { ...out });
    return out;
  }
}

/** Tolerant parse of the model's JSON answer; anything malformed is `unsure` with score 0. */
export function parseVerdict(text: string): LlmVerdict {
  const m = text.match(/\{[\s\S]*\}/);
  if (m) {
    try {
      const j = JSON.parse(m[0]) as { verdict?: unknown; score?: unknown; reason?: unknown };
      const verdict = j.verdict === "same" || j.verdict === "different" || j.verdict === "unsure" ? j.verdict : null;
      const score = typeof j.score === "number" && Number.isFinite(j.score) ? j.score : null;
      if (verdict && score !== null) {
        return { verdict, score: Math.max(0, Math.min(1, score)), reason: typeof j.reason === "string" ? j.reason : "" };
      }
    } catch {
      /* fall through */
    }
  }
  return { verdict: "unsure", score: 0, reason: "unparseable model answer" };
}

const SYSTEM = `You compare two prediction markets listed on different venues and decide whether they resolve identically in every possible world.
Read the resolution rules, sources, dates, time zones, thresholds and edge cases (cancellation, postponement, ties) of both.
Answer with one JSON object and nothing else: {"verdict":"same"|"different"|"unsure","score":<0..1>,"reason":"<one or two sentences>"}.
"same" only if no outcome exists where one resolves YES and the other NO. If rules are missing or ambiguous, answer "unsure".
"score" is your confidence that they resolve identically.`;

function describe(label: string, s: MatchSide): string {
  return [
    `Market ${label} (venue: ${s.venue})`,
    `Question: ${s.title}`,
    `Closes: ${s.closeTime ? s.closeTime.toISOString() : "unknown"}`,
    `Resolution source: ${s.source ?? "not given"}`,
    `Resolution rules: ${s.rules?.slice(0, 6000) ?? "not given"}`,
  ].join("\n");
}

/** LiteLLM proxy (OpenAI-compatible `/chat/completions`). Returns null when not configured. */
export function createLiteLlm(cfg: { url?: string; key?: string; model: string; fetchImpl?: typeof fetch; timeoutMs?: number }): MatchLlm | null {
  if (!cfg.url) return null;
  const f = cfg.fetchImpl ?? fetch;
  const endpoint = cfg.url.replace(/\/+$/, "") + "/chat/completions";
  return {
    async judge(a, b) {
      const res = await f(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", ...(cfg.key ? { authorization: `Bearer ${cfg.key}` } : {}) },
        body: JSON.stringify({
          model: cfg.model,
          temperature: 0,
          messages: [
            { role: "system", content: SYSTEM },
            { role: "user", content: `${describe("A", a)}\n\n${describe("B", b)}` },
          ],
        }),
        signal: AbortSignal.timeout(cfg.timeoutMs ?? 60_000),
      });
      if (!res.ok) throw new Error(`LiteLLM ${res.status}`);
      const body = (await res.json()) as { choices?: { message?: { content?: string | null } }[] };
      return parseVerdict(body.choices?.[0]?.message?.content ?? "");
    },
  };
}
