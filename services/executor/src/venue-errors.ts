/**
 * Maps adapter errors (`VenueError` from @forefi/venues: code + details.reason)
 * to what the app shows. Duck-typed so this package does not import the
 * adapters' source. Messages are plain words — no venue names (CLAUDE.md #10).
 */
import { type ApiErrorBody, formatUsd } from "@forefi/shared-types";

export type VenueFailure = { kind: "price_moved" } | { kind: "insufficient_funds" } | { kind: "error"; body: ApiErrorBody };

interface VenueErrorLike {
  name?: string;
  code?: unknown;
  message?: string;
  details?: { reason?: unknown; minMicros?: unknown };
}

export function classifyVenueError(err: unknown): VenueFailure {
  const e = (err ?? {}) as VenueErrorLike;
  const code = typeof e.code === "string" ? e.code : "";
  const reason = typeof e.details?.reason === "string" ? e.details.reason : "";
  if (reason === "price_moved") return { kind: "price_moved" };
  if (reason === "insufficient_funds") return { kind: "insufficient_funds" };
  switch (code) {
    case "min_size": {
      const min = typeof e.details?.minMicros === "string" && /^\d+$/.test(e.details.minMicros) ? BigInt(e.details.minMicros) : null;
      return { kind: "error", body: { code: "invalid", message: min ? `Minimum is $${formatUsd(min, min % 1_000_000n === 0n ? 0 : 2)} for this market.` : "That amount is too small for this market." } };
    }
    case "region_blocked":
      return { kind: "error", body: { code: "region_blocked", message: "Not open in your region" } };
    case "market_closed":
      return { kind: "error", body: { code: "market_closed", message: "This market is closed" } };
    case "no_liquidity":
      return { kind: "error", body: { code: "unavailable", message: "Not enough on offer right now. Try a smaller amount." } };
    case "invalid":
      if (reason === "insufficient_shares" || reason === "no_position") return { kind: "error", body: { code: "invalid", message: "You don't have that many shares" } };
      return { kind: "error", body: { code: "unavailable", message: "Couldn't place this order. Try again." } };
    default:
      return { kind: "error", body: { code: "unavailable", message: "Couldn't place this order. Try again." } };
  }
}

/** For the quote path: a body to show, or null when the error is just "this venue has no price". */
export function quoteErrorBody(err: unknown): ApiErrorBody | null {
  const f = classifyVenueError(err);
  if (f.kind !== "error") return null;
  return f.body.code === "unavailable" && !/offer/.test(f.body.message) ? null : f.body;
}
