/** DB order states (docs/ARCHITECTURE.md "Order state machine"). */
export type DbOrderState =
  | "QUOTED"
  | "ACCEPTED"
  | "NEEDS_SIGNATURE"
  | "PLACING"
  | "FILLED"
  | "PARTIAL"
  | "RECONCILED"
  | "FAILED"
  | "REFUNDING"
  | "REFUNDED";

/**
 * Allowed transitions. FAILED is terminal when nothing left the wallet (price
 * moved, refused signature, expired); it moves on to REFUNDING → REFUNDED only
 * when a transaction had already landed.
 */
export const TRANSITIONS: Record<DbOrderState, readonly DbOrderState[]> = {
  QUOTED: ["ACCEPTED"],
  ACCEPTED: ["PLACING", "NEEDS_SIGNATURE", "FAILED"],
  NEEDS_SIGNATURE: ["PLACING", "FAILED"],
  PLACING: ["PLACING", "NEEDS_SIGNATURE", "FILLED", "PARTIAL", "FAILED"],
  PARTIAL: ["PARTIAL", "FILLED", "RECONCILED"],
  FILLED: ["RECONCILED"],
  RECONCILED: [],
  FAILED: ["REFUNDING"],
  REFUNDING: ["REFUNDED", "RECONCILED"],
  REFUNDED: [],
};

export function canTransition(from: DbOrderState, to: DbOrderState): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: DbOrderState, to: DbOrderState): void {
  if (!canTransition(from, to)) throw new Error(`illegal order transition ${from} → ${to}`);
}

export const TERMINAL: readonly DbOrderState[] = ["RECONCILED", "REFUNDED"];
/** States the worker loop picks up (FAILED only when funds had left the wallet). */
export const WORK_STATES: readonly DbOrderState[] = ["ACCEPTED", "PLACING", "PARTIAL", "FILLED", "REFUNDING"];
/** Buy orders in these states hold part of the balance. */
export const RESERVING_STATES: readonly DbOrderState[] = ["ACCEPTED", "PLACING"];
