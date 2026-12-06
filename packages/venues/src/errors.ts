/**
 * Typed venue errors. Adapters translate whatever the venue returns into one
 * of these codes so the executor can branch without knowing venue specifics.
 */
export type VenueErrorCode =
  | "region_blocked"
  | "min_size"
  | "market_closed"
  | "no_liquidity"
  | "unavailable"
  | "invalid";

export interface VenueErrorDetails {
  /** Finer-grained reason inside a code, e.g. "price_moved", "insufficient_funds", "rate_limited". */
  reason?: string;
  /** Venue's own error code / HTTP status, for logs. */
  venueCode?: string;
  httpStatus?: number;
  [k: string]: unknown;
}

export class VenueError extends Error {
  readonly code: VenueErrorCode;
  readonly venue: string;
  readonly details: VenueErrorDetails;

  constructor(venue: string, code: VenueErrorCode, message: string, details: VenueErrorDetails = {}, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "VenueError";
    this.venue = venue;
    this.code = code;
    this.details = details;
  }
}

export function isVenueError(e: unknown, code?: VenueErrorCode): e is VenueError {
  return e instanceof VenueError && (code === undefined || e.code === code);
}
