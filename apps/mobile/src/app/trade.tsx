/** 12 Buy (+ 35 edge states). Route: /trade?marketId&outcome&eventId&copiedFrom */
import React from "react";
import { Pressable, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useQueryClient } from "@tanstack/react-query";
import type { ApiErrorBody, Order, Outcome } from "@forefi/shared-types";
import { C, sideColor } from "@/ui/theme";
import { Chip, Txt, goBack } from "@/ui/kit";
import { Keypad, Sheet, SlideToConfirm, applyKey, haptic } from "@/ui/trade";
import { newIdempotencyKey } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { K, refreshMoney, useBalance, useEvent, useUser } from "@/lib/queries";
import { cents, fromMicros, shares, toMicros } from "@/lib/format";
import { EdgeState, YoureIn } from "@/features/trade/blocks";
import { FAILED_LINE, errBody, isFinal, leaveTo, placeAndSign, sideLabel, useQuote } from "@/features/trade/flow";

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;
const CHIPS = [
  ["$10", "10"],
  ["$25", "25"],
  ["$100", "100"],
] as const;

export default function Trade() {
  const params = useLocalSearchParams<{ marketId?: string; outcome?: string; copiedFrom?: string; eventId?: string }>();
  const marketId = one(params.marketId) ?? "";
  const eventId = one(params.eventId);
  const copiedFrom = one(params.copiedFrom);

  const auth = useAuth();
  const qc = useQueryClient();
  const event = useEvent(eventId);
  const balance = useBalance();
  const copied = useUser(copiedFrom);

  const [side, setSide] = React.useState<Outcome>(one(params.outcome) === "no" ? "no" : "yes");
  const [amount, setAmount] = React.useState("25");
  const [busy, setBusy] = React.useState(false);
  const [edge, setEdge] = React.useState<ApiErrorBody | null>(null);
  const [line, setLine] = React.useState<string | null>(null);
  const [done, setDone] = React.useState<Order | null>(null);
  /** Prices learnt from quotes, used when the event does not carry this market. */
  const [seen, setSeen] = React.useState<{ yes?: string; no?: string }>({});
  /** One idempotency key per slide; kept for a retry of the same bet when the answer never arrived. */
  const slide = React.useRef<{ sig: string; key: string } | null>(null);

  const market = event.data?.markets.find((m) => m.id === marketId);
  const caption = event.data ? (event.data.isMulti && market && market.title !== event.data.title ? `${event.data.title} · ${market.title}` : event.data.title) : undefined;
  const price = (o: Outcome): string | null => (o === "yes" ? market?.yesPrice : market?.noPrice) ?? seen[o] ?? null;

  const usdMicros = toMicros(amount);
  const hasAmount = BigInt(usdMicros) > 0n;
  const { quote, error: quoteError, refresh } = useQuote(marketId && hasAmount && !done ? { marketId, outcome: side, side: "buy", usd: usdMicros } : null);

  React.useEffect(() => {
    if (quote) setSeen((s) => (s[quote.outcome] === quote.avgPrice ? s : { ...s, [quote.outcome]: quote.avgPrice }));
  }, [quote]);

  // "You get … shares · Win $…": the real quote, or the displayed price until it lands.
  const shown = price(side);
  const est = shown && BigInt(shown) > 0n ? ((BigInt(usdMicros) * 1_000_000n) / BigInt(shown)).toString() : null;
  const getShares = !hasAmount ? "0" : (quote?.shares ?? est);
  const win = !hasAmount ? "0" : (quote?.payout ?? est);

  const fail = (b: ApiErrorBody) => {
    haptic("error");
    if (b.code === "insufficient_balance" || b.code === "region_blocked" || (b.code === "price_moved" && b.newQuoteId)) setEdge(b);
    else setLine(b.message || FAILED_LINE);
    if (b.code === "quote_expired" || b.code === "price_moved") refresh();
  };

  const settle = (order: Order) => {
    if (order.state === "filled" || order.state === "partial") {
      refreshMoney(qc);
      if (order.eventId) void qc.invalidateQueries({ queryKey: K.event(order.eventId) });
      haptic("success");
      setEdge(null);
      setDone(order);
    } else if (order.state === "placing" || order.state === "needs_signature") {
      router.replace(`/order/${order.id}` as never);
    } else fail(order.error ?? { code: "unavailable", message: FAILED_LINE });
  };

  const place = async (quoteId: string, opts: { acceptPrice?: boolean } = {}) => {
    if (busy) return;
    const sig = `${marketId}|${side}|${amount}`;
    if (opts.acceptPrice || slide.current?.sig !== sig) slide.current = { sig, key: newIdempotencyKey() };
    const key = slide.current!.key;
    setBusy(true);
    setLine(null);
    try {
      const order = await placeAndSign({ quoteId, idempotencyKey: key, acceptPrice: opts.acceptPrice, copiedFrom }, auth.signTransactions);
      slide.current = null;
      settle(order);
    } catch (e) {
      if (isFinal(e)) slide.current = null;
      fail(errBody(e));
    } finally {
      setBusy(false);
    }
  };

  const pick = (o: Outcome) => {
    setSide(o);
    setEdge(null);
    setLine(null);
  };
  const edit = (next: string) => {
    setAmount(next);
    setLine(null);
  };

  const color = sideColor(side);
  const message = line ?? (quoteError && quoteError.code !== "region_blocked" ? quoteError.message : null);
  const blocked: ApiErrorBody | null = edge ?? (quoteError?.code === "region_blocked" ? quoteError : null);

  return (
    <Sheet caption={caption} onDismiss={() => goBack()}>
      {done ? (
        <YoureIn sharesFilled={done.sharesFilled} outcome={done.outcome} onShare={() => router.replace(`/share?orderId=${done.id}` as never)} onDone={() => goBack()} />
      ) : (
        <>
          <View style={{ flexDirection: "row", backgroundColor: C.night, borderRadius: 14, padding: 4 }} accessibilityRole="tablist">
            {(["yes", "no"] as const).map((o) => {
              const on = o === side;
              const p = price(o);
              const label = p ? `${sideLabel(o)} ${cents(p)}` : sideLabel(o);
              return (
                <Pressable key={o} accessibilityRole="tab" accessibilityLabel={label} accessibilityState={{ selected: on }} disabled={busy} onPress={() => pick(o)} hitSlop={{ top: 4, bottom: 4 }} style={{ flex: 1, height: 40, borderRadius: 11, backgroundColor: on ? sideColor(o) : "transparent", alignItems: "center", justifyContent: "center" }}>
                  <Txt s={15} w="bold" c={on ? C.night : C.muted}>
                    {label}
                  </Txt>
                </Pressable>
              );
            })}
          </View>

          <Pressable accessibilityRole={edge ? "button" : "text"} accessibilityLabel={edge ? "Change amount" : undefined} disabled={!edge || busy} onPress={() => setEdge(null)} style={{ alignItems: "center", gap: 4, paddingVertical: 6 }}>
            <Txt w="display" s={60} lh={1} style={{ letterSpacing: -2 }} numberOfLines={1} adjustsFontSizeToFit>
              ${amount || "0"}
            </Txt>
            <Txt s={15} c={C.text2} center>
              You get{" "}
              <Txt s={15} w="bold">
                {getShares ? shares(getShares) : "…"} shares
              </Txt>{" "}
              · Win{" "}
              <Txt s={15} w="bold" c={color}>
                {win ? `$${shares(win)}` : "…"}
              </Txt>
            </Txt>
            {copiedFrom && copied.data ? (
              <Txt s={13} c={C.muted} center>
                You copy at the live price. It can differ from {copied.data.handle}'s.
              </Txt>
            ) : null}
            {message && !blocked ? (
              <Txt s={13} c={C.noText} center>
                {message}
              </Txt>
            ) : null}
          </Pressable>

          {blocked ? (
            <EdgeState
              error={blocked}
              outcome={side}
              busy={busy}
              onAddMoney={() => {
                setEdge(null);
                router.push("/deposit" as never);
              }}
              onCancel={() => setEdge(null)}
              onStillIn={() => {
                if (blocked.newQuoteId) void place(blocked.newQuoteId, { acceptPrice: true });
              }}
              onSimilar={() => leaveTo("/explore")}
            />
          ) : (
            <>
              <View style={{ flexDirection: "row", gap: 8 }}>
                {CHIPS.map(([label, v]) => (
                  <Chip key={v} label={label} onPress={() => edit(v)} />
                ))}
                <Chip
                  label="Max"
                  onPress={() => {
                    if (balance.data) edit(fromMicros(balance.data.available));
                  }}
                />
              </View>

              <Keypad onKey={(k) => edit(applyKey(amount, k))} />

              <SlideToConfirm
                label={`Slide to buy ${sideLabel(side)}`}
                color={color}
                busy={busy}
                disabled={!quote}
                onConfirm={() => {
                  if (quote) void place(quote.quoteId);
                }}
              />
            </>
          )}
        </>
      )}
    </Sheet>
  );
}
