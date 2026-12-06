/** Shared trade plumbing for 12 Buy / 13 Order / 15 Sell: quotes, placing, signing, leaving. */
import React from "react";
import { router } from "expo-router";
import type { ApiErrorBody, Order, Outcome, Quote, QuoteReq } from "@forefi/shared-types";
import { api, ApiError } from "@/lib/api";

export const FAILED_LINE = "That didn't go through. Your money is back in your balance.";

export const sideLabel = (o: Outcome) => (o === "yes" ? "YES" : "NO");

/** Title of a row that may be one answer of a many-answer event. */
export function rowTitle(r: { eventTitle: string; marketTitle: string; isMulti?: boolean }): string {
  if (r.isMulti && r.marketTitle && r.marketTitle !== r.eventTitle) return `${r.eventTitle} · ${r.marketTitle}`;
  return r.eventTitle || r.marketTitle;
}

export function errBody(e: unknown): ApiErrorBody {
  if (e instanceof ApiError) return e.body;
  return { code: "unavailable", message: "Something went wrong. Try again." };
}

/** True when the server gave a final answer, so the same slide must not be replayed with the same key. */
export function isFinal(e: unknown): boolean {
  return e instanceof ApiError && e.status >= 400 && e.status < 500;
}

/** Close every sheet / pushed screen, then land on a tab ("/", "/explore", "/portfolio"). */
export function leaveTo(path: string) {
  if (router.canDismiss()) router.dismissAll();
  router.navigate(path as never);
}

/**
 * Place the order; when it needs a confirmation on this device, sign and post.
 * If the on-device step is cancelled the order comes back still `needs_signature`
 * and the caller sends the user to /order/<id>, where they can confirm again.
 */
export async function placeAndSign(
  p: { quoteId: string; idempotencyKey: string; acceptPrice?: boolean; copiedFrom?: string },
  sign: (base64: string[]) => Promise<string[]>,
): Promise<Order> {
  const order = await api.placeOrder(p);
  return signIfNeeded(order, sign);
}

export async function signIfNeeded(order: Order, sign: (base64: string[]) => Promise<string[]>): Promise<Order> {
  if (order.state !== "needs_signature" || !order.toSign?.length) return order;
  let signed: string[];
  try {
    signed = await sign(order.toSign.map((t) => t.base64));
  } catch {
    return order;
  }
  return api.orderSigned(order.id, signed);
}

/**
 * Live quote for the current input: 250ms debounce, stale requests aborted,
 * refreshed when it expires. `quote` is only set while it matches the input.
 */
export function useQuote(req: QuoteReq | null) {
  const key = req ? `${req.marketId}|${req.outcome}|${req.side}|${req.usd ?? ""}|${req.shares ?? ""}` : "";
  const [st, setSt] = React.useState<{ key: string; quote: Quote | null; error: ApiErrorBody | null }>({ key: "", quote: null, error: null });
  const [tick, setTick] = React.useState(0);
  const reqRef = React.useRef(req);
  reqRef.current = req;

  React.useEffect(() => {
    if (!key) return;
    const ac = new AbortController();
    const t = setTimeout(() => {
      const r = reqRef.current;
      if (!r) return;
      api.quote(r, ac.signal).then(
        (q) => {
          if (!ac.signal.aborted) setSt({ key, quote: q, error: null });
        },
        (e: unknown) => {
          if (!ac.signal.aborted) setSt({ key, quote: null, error: errBody(e) });
        },
      );
    }, 250);
    return () => {
      clearTimeout(t);
      ac.abort();
    };
  }, [key, tick]);

  const quote = key && st.key === key ? st.quote : null;
  const error = key && st.key === key ? st.error : null;

  React.useEffect(() => {
    if (!quote) return;
    const at = new Date(quote.expiresAt).getTime();
    if (!Number.isFinite(at)) return;
    const t = setTimeout(() => setTick((n) => n + 1), Math.max(1000, at - Date.now()));
    return () => clearTimeout(t);
  }, [quote]);

  const refresh = React.useCallback(() => setTick((n) => n + 1), []);
  return { quote, error, refresh };
}
