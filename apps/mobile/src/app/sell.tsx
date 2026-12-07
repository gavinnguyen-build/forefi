/** 15 Sell. Route: /sell?marketId&outcome&eventId */
import React from "react";
import { View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useQueryClient } from "@tanstack/react-query";
import type { ApiErrorBody, Order, Outcome } from "@forefi/shared-types";
import { C, sideText } from "@/ui/theme";
import { Chip, DemoTag, Txt, goBack } from "@/ui/kit";
import { Sheet, SlideToConfirm, haptic } from "@/ui/trade";
import { newIdempotencyKey } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { K, refreshMoney, useEvent, usePortfolio } from "@/lib/queries";
import { cents, shares, usd } from "@/lib/format";
import { EdgeState } from "@/features/trade/blocks";
import { FAILED_LINE, errBody, isFinal, leaveTo, placeAndSign, rowTitle, sideLabel, useQuote } from "@/features/trade/flow";

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;
const PARTS = [
  [25, "25%"],
  [50, "50%"],
  [75, "75%"],
  [100, "All"],
] as const;

export default function Sell() {
  const params = useLocalSearchParams<{ marketId?: string; outcome?: string; eventId?: string }>();
  const marketId = one(params.marketId) ?? "";
  const eventId = one(params.eventId);
  const outcome: Outcome = one(params.outcome) === "no" ? "no" : "yes";

  const auth = useAuth();
  const qc = useQueryClient();
  const portfolio = usePortfolio();
  const event = useEvent(eventId);

  const [part, setPart] = React.useState<number>(100);
  const [busy, setBusy] = React.useState(false);
  const [line, setLine] = React.useState<string | null>(null);
  const [blockedErr, setBlockedErr] = React.useState<ApiErrorBody | null>(null);
  const slide = React.useRef<{ sig: string; key: string } | null>(null);

  const match = (r: { marketId: string; outcome: Outcome }) => r.marketId === marketId && r.outcome === outcome;
  const position = portfolio.data?.open.find(match) ?? event.data?.myPositions.find(match);
  const loaded = !!portfolio.data || !!event.data;

  const held = position ? BigInt(position.shares) : 0n;
  const selling = (held * BigInt(part)) / 100n;
  const { quote, error: quoteError, refresh } = useQuote(position && selling > 0n ? { marketId, outcome, side: "sell", shares: selling.toString() } : null);

  // Until the quote lands, show the same fraction of what the position is worth now.
  const get = quote ? quote.usd : position ? ((BigInt(position.value) * BigInt(part)) / 100n).toString() : null;
  const profit = quote?.profit ?? (position ? (((BigInt(position.value) - BigInt(position.cost)) * BigInt(part)) / 100n).toString() : null);
  const gain = profit == null || BigInt(profit) >= 0n;

  const settle = (order: Order) => {
    refreshMoney(qc);
    if (order.eventId) void qc.invalidateQueries({ queryKey: K.event(order.eventId) });
    if (order.state === "placing" || order.state === "needs_signature") {
      router.replace(`/order/${order.id}` as never);
    } else if (order.state === "filled" || order.state === "partial") {
      haptic("success");
      leaveTo("/portfolio");
    } else {
      haptic("error");
      if (order.error?.code === "region_blocked") setBlockedErr(order.error);
      else setLine(order.error?.message || FAILED_LINE);
    }
  };

  const place = async (quoteId: string) => {
    if (busy) return;
    const sig = `${marketId}|${outcome}|${selling}`;
    if (slide.current?.sig !== sig) slide.current = { sig, key: newIdempotencyKey() };
    const key = slide.current.key;
    setBusy(true);
    setLine(null);
    try {
      const order = await placeAndSign({ quoteId, idempotencyKey: key }, auth.signTransactions);
      slide.current = null;
      settle(order);
    } catch (e) {
      if (isFinal(e)) slide.current = null;
      const b = errBody(e);
      haptic("error");
      if (b.code === "region_blocked") setBlockedErr(b);
      else setLine(b.message || FAILED_LINE);
      if (b.code === "quote_expired" || b.code === "price_moved") refresh();
    } finally {
      setBusy(false);
    }
  };

  // 35 Edge states: a region answer (from the quote or the order) shows the designed card instead of the controls.
  const blocked = blockedErr ?? (quoteError?.code === "region_blocked" ? quoteError : null);
  const message = blocked ? null : (line ?? quoteError?.message ?? (loaded && !position ? "Nothing to sell here." : null));

  return (
    <Sheet caption={position ? rowTitle(position) : event.data?.title} captionColor={C.muted} gap={18} onDismiss={() => goBack("/portfolio")}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Txt w="display" s={22}>
            Sell{" "}
            <Txt w="display" s={22} c={sideText(outcome)}>
              {sideLabel(outcome)}
            </Txt>
          </Txt>
          {/* Demo mode: a paper trade at the live price (or a demo market) — same tag as on the cards. */}
          {quote?.demo || event.data?.demo ? <DemoTag /> : null}
        </View>
        {position ? (
          <Txt s={14} c={C.text2}>
            {shares(position.shares)} shares · {cents(position.sellPrice)}
          </Txt>
        ) : null}
      </View>

      <View style={{ alignItems: "center", gap: 6, paddingVertical: 10 }}>
        <Txt s={14} c={C.muted}>
          You get
        </Txt>
        <Txt w="display" s={60} lh={1} numberOfLines={1} adjustsFontSizeToFit>
          {get ? usd(get) : "…"}
        </Txt>
        {message ? (
          <Txt s={15} w="semi" c={C.noText} center>
            {message}
          </Txt>
        ) : profit != null ? (
          <Txt s={15} w="semi" c={gain ? C.yes : C.noText}>
            {usd(profit, { sign: true })} {gain ? "profit" : "loss"}
          </Txt>
        ) : null}
      </View>

      {blocked ? (
        <EdgeState error={blocked} onAddMoney={() => leaveTo("/")} onCancel={() => setBlockedErr(null)} onStillIn={() => setBlockedErr(null)} onSimilar={() => leaveTo("/explore")} />
      ) : (
        <>
          <View style={{ flexDirection: "row", gap: 8 }}>
            {PARTS.map(([v, label]) => (
              <Chip
                key={v}
                label={label}
                h={44}
                selected={part === v}
                onPress={() => {
                  setPart(v);
                  setLine(null);
                }}
              />
            ))}
          </View>

          <SlideToConfirm
            label="Slide to sell"
            color={C.text}
            busy={busy}
            disabled={!quote}
            onConfirm={() => {
              if (quote) void place(quote.quoteId);
            }}
          />
        </>
      )}
    </Sheet>
  );
}
