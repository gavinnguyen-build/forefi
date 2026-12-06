/** 30 Add liquidity — "Back this market". */
import React from "react";
import { View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, newIdempotencyKey } from "@/lib/api";
import { K, refreshMoney } from "@/lib/queries";
import { useAuth } from "@/lib/auth";
import { day, pct, usd } from "@/lib/format";
import { C } from "@/ui/theme";
import { Chip, Header, Screen, SkeletonCard, Txt, goBack } from "@/ui/kit";
import { haptic } from "@/ui/trade";
import { BigBtn, FormBody, Oops, Row, RowCard, Spacer, moneyError, settleOrder, useCrewMarket } from "@/features/social/parts";

const AMOUNTS = ["20000000", "50000000", "100000000", "250000000"];

export default function AddLiquidity() {
  const { marketId, eventId: eventIdParam } = useLocalSearchParams<{ marketId: string; eventId?: string }>();
  const qc = useQueryClient();
  const auth = useAuth();
  const m = useCrewMarket(marketId, eventIdParam);
  const [amount, setAmount] = React.useState("50000000");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const idem = React.useRef<{ key: string; for: string } | null>(null);

  const quote = useQuery({
    queryKey: ["liquidity-quote", marketId, amount],
    queryFn: () => api.liquidityQuote(marketId!, amount),
    enabled: !!marketId,
    placeholderData: keepPreviousData,
  });
  const q = quote.data;
  const fresh = !!q && !quote.isPlaceholderData;
  const label = usd(amount, { dp: 0 });

  const submit = async () => {
    if (!marketId) return;
    if (!idem.current || idem.current.for !== amount) idem.current = { key: newIdempotencyKey(), for: amount };
    setBusy(true);
    setError(null);
    try {
      const order = await api.addLiquidity(marketId, amount, idem.current.key);
      await settleOrder(order, auth.signTransactions);
      idem.current = null;
      haptic("success");
      refreshMoney(qc);
      if (m.eventId) await qc.invalidateQueries({ queryKey: K.event(m.eventId) });
      goBack(m.eventId ? `/event/${m.eventId}` : "/");
    } catch (e) {
      haptic("error");
      setError(moneyError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <Header title="Back this market" />
      <FormBody>
        {m.loading ? (
          <SkeletonCard />
        ) : m.missing ? (
          <Oops line="Open this from the market page." />
        ) : !m.title ? (
          <Oops line="Couldn't load this market." onRetry={() => void m.refetch()} />
        ) : (
          <>
            <View style={{ backgroundColor: C.card, borderRadius: 18, padding: 16, flexDirection: "row", alignItems: "center", gap: 12 }}>
              <Txt s={15} w="semi" lh={1.35} style={{ flex: 1 }}>
                {m.title}
              </Txt>
              {m.market || m.made ? (
                <Txt w="display" s={20} c={C.yes}>
                  {pct(m.market?.chance ?? m.made?.chance ?? 0)}
                </Txt>
              ) : null}
            </View>

            <View style={{ paddingTop: 18, paddingBottom: 4, alignItems: "center", gap: 6 }}>
              <Txt w="display" s={60} style={{ lineHeight: 60 }}>
                {label}
              </Txt>
              <Txt s={14} c={quote.isError ? C.noText : C.muted} onPress={quote.isError ? () => void quote.refetch() : undefined}>
                {quote.isError ? "Couldn't get the pool. Tap to try again." : q ? `Pool ${usd(q.pool, { dp: 0 })} → ${usd(q.poolAfter, { dp: 0 })}` : " "}
              </Txt>
            </View>

            <View style={{ flexDirection: "row", gap: 8 }}>
              {AMOUNTS.map((a) => (
                <Chip key={a} label={usd(a, { dp: 0 })} fs={16} selected={amount === a} onPress={() => (haptic(), setAmount(a))} />
              ))}
            </View>

            <RowCard>
              <Row label="Your share of fees">
                <Txt w="display" s={20}>
                  {q ? pct(q.feeSharePct, { dp: 1 }) : "—"}
                </Txt>
              </Row>
              <Row label="Paid back">
                <Txt s={15} c={C.text2}>
                  {q ? `bit by bit until ${day(q.paidBackUntil)}` : "—"}
                </Txt>
              </Row>
            </RowCard>

            {error ? (
              <Txt s={14} c={C.noText} center>
                {error}
              </Txt>
            ) : null}
            <Spacer />
            <BigBtn label={`Add ${label}`} disabled={!fresh} loading={busy} onPress={() => void submit()} />
          </>
        )}
      </FormBody>
    </Screen>
  );
}
