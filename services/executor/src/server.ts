/** Internal HTTP API (docs/ARCHITECTURE.md "Executor internal API"). node:http, no framework. */
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ApiErrorBody, CreateMarketReq, Outcome, Side } from "@forefi/shared-types";
import type { BalanceService } from "./balance.js";
import type { ChartService } from "./chart.js";
import type { CreatorPayoutService } from "./creator-payouts.js";
import type { CrewService } from "./crew.js";
import { ApiError, invalid } from "./errors.js";
import { parseMicros } from "./json.js";
import { type OrderMachine, serializeOrder } from "./orders.js";
import { type QuoteService, quoteToWire } from "./quote.js";
import type { RedeemService } from "./redeem.js";
import type { SweepService } from "./sweep.js";
import type { WithdrawService } from "./withdraw.js";

export interface AppDeps {
  internalKey: string;
  quotes: QuoteService;
  machine: OrderMachine;
  balance: BalanceService;
  withdraw: WithdrawService;
  crew: CrewService;
  redeem: RedeemService;
  sweep: SweepService;
  chart: ChartService;
  creatorPayouts: CreatorPayoutService;
  health: () => Promise<Record<string, unknown>>;
}

type Body = Record<string, unknown>;
interface Req {
  params: string[];
  query: URLSearchParams;
  body: Body;
}
type Handler = (req: Req) => Promise<unknown>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID = "([0-9a-fA-F-]{36})";

function uuid(v: unknown, field: string): string {
  if (typeof v !== "string" || !UUID.test(v)) throw invalid(`${field} must be a uuid`);
  return v;
}
function str(v: unknown, field: string, max = 512): string {
  if (typeof v !== "string" || v.length === 0 || v.length > max) throw invalid(`${field} is required`);
  return v;
}
function outcome(v: unknown): Outcome {
  if (v !== "yes" && v !== "no") throw invalid("outcome must be yes or no");
  return v;
}
function side(v: unknown): Side {
  if (v !== "buy" && v !== "sell") throw invalid("side must be buy or sell");
  return v;
}
function micros(v: unknown, field: string): bigint {
  try {
    return parseMicros(v, field);
  } catch (err) {
    throw invalid((err as Error).message);
  }
}
function optMicros(v: unknown, field: string): bigint | undefined {
  return v === undefined || v === null || v === "" ? undefined : micros(v, field);
}

async function readBody(req: IncomingMessage): Promise<Body> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > 2_000_000) throw invalid("body too large");
    chunks.push(buf);
  }
  if (size === 0) return {};
  try {
    const v: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
    return v as Body;
  } catch {
    throw invalid("body must be a JSON object");
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(json) });
  res.end(json);
}

function keyOk(given: string | string[] | undefined, expected: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createApp(d: AppDeps): Server {
  const routes: { method: string; re: RegExp; handler: Handler; open?: boolean }[] = [];
  const add = (method: string, path: string, handler: Handler, open = false) => routes.push({ method, re: new RegExp(`^${path}$`), handler, open });

  add("GET", "/internal/health", () => d.health(), true);

  add("POST", "/internal/quote", async ({ body }) => {
    const slippage = body.slippageBps;
    if (slippage !== undefined && (typeof slippage !== "number" || !Number.isInteger(slippage) || slippage < 0 || slippage > 5_000)) throw invalid("slippageBps must be 0–5000");
    const r = await d.quotes.quote({
      userId: uuid(body.userId, "userId"),
      marketId: uuid(body.marketId, "marketId"),
      outcome: outcome(body.outcome),
      side: side(body.side),
      usd: optMicros(body.usd, "usd"),
      shares: optMicros(body.shares, "shares"),
      slippageBps: slippage as number | undefined,
    });
    return quoteToWire(r);
  });

  add("POST", "/internal/orders", async ({ body }) => {
    const order = await d.machine.create({
      userId: uuid(body.userId, "userId"),
      quoteId: uuid(body.quoteId, "quoteId"),
      idempotencyKey: str(body.idempotencyKey, "idempotencyKey", 200),
      acceptPrice: body.acceptPrice === true,
      copiedFromUserId: body.copiedFromUserId ? uuid(body.copiedFromUserId, "copiedFromUserId") : null,
    });
    return serializeOrder(order);
  });

  // `userId` is optional on these routes; when the caller sends it, the resource must belong to that user.
  const optUuid = (v: unknown, field: string): string | undefined => (v === undefined || v === null ? undefined : uuid(v, field));

  add("GET", `/internal/orders/${ID}`, async ({ params, query }) => serializeOrder(await d.machine.get(uuid(params[0], "id"), optUuid(query.get("userId"), "userId"))));

  add("POST", `/internal/orders/${ID}/signed`, async ({ params, body }) => {
    const signed = body.signed;
    if (!Array.isArray(signed) || signed.length === 0 || signed.some((s) => typeof s !== "string")) throw invalid("signed must be a list of base64 transactions");
    return serializeOrder(await d.machine.submitSigned(uuid(params[0], "id"), signed as string[], optUuid(body.userId, "userId")));
  });

  add("GET", `/internal/balance/${ID}`, async ({ params }) => ({ available: (await d.balance.getAvailable(uuid(params[0], "userId"))).toString() }));

  add("POST", "/internal/withdraw", ({ body }) => d.withdraw.create({ userId: uuid(body.userId, "userId"), amount: micros(body.amount, "amount"), toAddress: str(body.toAddress, "toAddress", 64) }));

  add("POST", `/internal/withdraw/${ID}/signed`, ({ params, body }) => d.withdraw.signed(uuid(params[0], "id"), str(body.signed, "signed", 10_000), optUuid(body.userId, "userId")));

  add("POST", "/internal/crew/markets", async ({ body }) => {
    if (!body.req || typeof body.req !== "object") throw invalid("req is required");
    const r = await d.crew.createMarkets({ userId: uuid(body.userId, "userId"), req: body.req as CreateMarketReq, idempotencyKey: str(body.idempotencyKey, "idempotencyKey", 200) });
    return { eventId: r.eventId, marketIds: r.marketIds, order: serializeOrder(r.order) };
  });

  add("POST", `/internal/crew/markets/${ID}/resolve`, ({ params, body }) => d.crew.resolve(uuid(params[0], "marketId"), body.outcome === "cancel" ? "cancel" : outcome(body.outcome)));

  add("GET", `/internal/crew/markets/${ID}/liquidity`, ({ params, query }) => d.crew.liquidityQuote(uuid(params[0], "marketId"), micros(query.get("usd"), "usd")));

  add("POST", `/internal/crew/markets/${ID}/liquidity`, async ({ params, body }) =>
    serializeOrder(await d.crew.addLiquidity({ userId: uuid(body.userId, "userId"), marketId: uuid(params[0], "marketId"), usd: micros(body.usd, "usd"), idempotencyKey: str(body.idempotencyKey, "idempotencyKey", 200) })),
  );

  add("POST", "/internal/redeem", ({ body }) => d.redeem.redeem({ userId: uuid(body.userId, "userId"), marketId: uuid(body.marketId, "marketId"), outcome: outcome(body.outcome) }));

  add("POST", "/internal/sweep", ({ body }) => d.sweep.sweep(uuid(body.userId, "userId")));

  // Creator earnings payout (docs/DECISIONS.md D5): the API inserted the ledger row; this sends it. Idempotent.
  add("POST", `/internal/creator-payouts/${ID}/send`, ({ params }) => d.creatorPayouts.send(uuid(params[0], "id")));

  add("GET", "/internal/chart", ({ query }) => d.chart.chart(uuid(query.get("marketId"), "marketId"), query.get("range") ?? "1D"));

  return createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://internal");
        const path = url.pathname.replace(/\/+$/, "") || "/";
        const match = routes.map((r) => ({ r, m: r.method === req.method ? r.re.exec(path) : null })).find((x) => x.m);
        if (!match?.m) {
          const known = routes.some((r) => r.re.test(path));
          throw new ApiError(known ? "invalid" : "not_found", known ? "method not allowed" : "no such route", {}, known ? 405 : 404);
        }
        if (!match.r.open && !keyOk(req.headers["x-internal-key"], d.internalKey)) throw new ApiError("unauthorized", "missing or wrong x-internal-key");
        const body = req.method === "POST" ? await readBody(req) : {};
        const out = await match.r.handler({ params: match.m.slice(1), query: url.searchParams, body });
        send(res, 200, out);
      } catch (err) {
        if (err instanceof ApiError) return send(res, err.status, err.body);
        // Stack/message only — never the error object itself (SDK errors can carry request headers).
        console.error(`[executor] ${req.method} ${req.url}:`, err instanceof Error ? (err.stack ?? err.message) : String(err));
        send(res, 500, { code: "unavailable", message: "Something went wrong" } satisfies ApiErrorBody);
      }
    })();
  });
}
