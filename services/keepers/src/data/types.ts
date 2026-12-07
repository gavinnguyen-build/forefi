import type { Outcome } from "@forefi/shared-types";

/**
 * What a data source says about one crew market right now.
 *  - wait: no final value yet (the expiry path cancels at resultBy + grace).
 *  - resolve: Yes/No outcome, or for a group the index of the winning answer (`winner`).
 *  - cancel: the event did not happen as declared (postponed / cancelled / abandoned) → Yes/No NO, group every answer NO.
 */
export type DataDecision =
  | { kind: "wait"; why: string }
  | { kind: "resolve"; outcome: Outcome; winner?: number; evidence: Record<string, unknown> }
  | { kind: "cancel"; why: string; evidence: Record<string, unknown> };
