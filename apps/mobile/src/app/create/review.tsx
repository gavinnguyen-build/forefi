/** 27 Open a market · Review. */
import React from "react";
import { View } from "react-native";
import { router } from "expo-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, newIdempotencyKey } from "@/lib/api";
import { refreshMoney, useMe, K } from "@/lib/queries";
import { useAuth } from "@/lib/auth";
import { dayTime, usd } from "@/lib/format";
import { C } from "@/ui/theme";
import { Header, Screen, Txt, hair } from "@/ui/kit";
import { Icon } from "@/ui/icons";
import { Cover } from "@/ui/market";
import { haptic } from "@/ui/trade";
import { BigBtn, FormBody, Spacer, moneyError, settleOrder } from "@/features/social/parts";
import { moneyValid, questionValid, rulesValid, toReq, useDraft } from "@/features/create/draft";

function Line({ label, value, color = C.text, last }: { label: string; value: string; color?: string; last?: boolean }) {
  return (
    <View style={[{ flexDirection: "row", justifyContent: "space-between", gap: 12, paddingVertical: 11 }, last ? null : hair]}>
      <Txt s={15} c={C.text2}>
        {label}
      </Txt>
      <Txt s={15} w="semi" c={color} numberOfLines={1} style={{ flexShrink: 1 }}>
        {value}
      </Txt>
    </View>
  );
}

const SEEN_BY = { everyone: "everyone", crew: "your crew", tagged: "tagged friends" } as const;

export default function CreateReview() {
  const d = useDraft();
  const auth = useAuth();
  const me = useMe();
  const qc = useQueryClient();
  const complete = questionValid(d) && rulesValid(d) && moneyValid(d);
  const req = React.useMemo(() => (complete ? toReq(d) : null), [complete, d]);
  const reqKey = req ? JSON.stringify(req) : "";

  const check = useQuery({ queryKey: ["crew-check", "review", reqKey], queryFn: () => api.crewCheck(req!), enabled: !!req, staleTime: 30_000 });
  const c = check.data;

  // One key per draft: a retry after a dropped connection can't open the market twice.
  const idem = React.useRef<{ key: string; for: string } | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const submit = async () => {
    if (!req || !c?.ok) return;
    if (!idem.current || idem.current.for !== reqKey) idem.current = { key: newIdempotencyKey(), for: reqKey };
    setBusy(true);
    setError(null);
    try {
      const res = await api.crewCreate(req, idem.current.key);
      await settleOrder(res.order, auth.signTransactions);
      haptic("success");
      refreshMoney(qc);
      if (me.data) void qc.invalidateQueries({ queryKey: K.user(me.data.id) });
      if (router.canDismiss()) router.dismissAll();
      router.push(`/event/${res.eventId}` as never);
      d.reset();
    } catch (e) {
      haptic("error");
      setError(moneyError(e));
    } finally {
      setBusy(false);
    }
  };

  const odds = Math.round(d.startingOddsPct);
  const answers = d.preview?.answers ?? "yes_no";
  const labels = answers === "yes_no" ? null : answers;

  return (
    <Screen>
      <Header title="Review" />
      <FormBody gap={16}>
        <View style={{ backgroundColor: C.card, borderRadius: 20, padding: 14, gap: 12 }}>
          <View style={{ height: 96, borderRadius: 14, overflow: "hidden" }}>
            {/* No photo: the scene for the market's category, with the asset it names (◎ for a Solana price market). */}
            <Cover imageUrl={req?.coverUrl ?? d.coverUrl} h={96} category={d.preview?.category ?? "crew"} title={d.question} />
          </View>
          <Txt s={16} w="semi" lh={1.35}>
            {d.question.trim()}
          </Txt>
          {labels ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {labels.map((l, i) => (
                <View key={i} style={{ height: 40, paddingHorizontal: 14, borderRadius: 12, backgroundColor: C.cardHi, alignItems: "center", justifyContent: "center" }}>
                  <Txt s={14} w="bold" c={C.text2}>
                    {l}
                  </Txt>
                </View>
              ))}
            </View>
          ) : (
            <View style={{ flexDirection: "row", gap: 8 }}>
              <View style={{ flex: 1, height: 40, borderRadius: 12, backgroundColor: C.yesTint, alignItems: "center", justifyContent: "center" }}>
                <Txt s={14} w="bold" c={C.yes}>{`YES ${odds}¢`}</Txt>
              </View>
              <View style={{ flex: 1, height: 40, borderRadius: 12, backgroundColor: C.noTint, alignItems: "center", justifyContent: "center" }}>
                <Txt s={14} w="bold" c={C.noText}>{`NO ${100 - odds}¢`}</Txt>
              </View>
            </View>
          )}
        </View>

        <View style={{ backgroundColor: C.card, borderRadius: 18, paddingVertical: 4, paddingHorizontal: 16 }}>
          <Line label="Seed" value={usd(d.seed, { dp: 0 })} />
          <Line label="Trading stops" value={d.preview ? dayTime(d.preview.tradingStops) : "—"} />
          <Line label="Settled by" value={d.preview?.label || "—"} />
          <Line label="You earn" value={c ? `${c.creatorFeePct}% of every trade` : "—"} color={C.purpleText} />
          <Line label="Earned so far" value={c ? usd(c.creatorEarnings) : "—"} color={C.purpleText} last />
        </View>

        {!complete ? (
          <Txt s={14} c={C.noText}>
            Something is missing. Go back and fill it in.
          </Txt>
        ) : check.isLoading ? (
          <Txt s={14} c={C.muted}>
            Checking…
          </Txt>
        ) : check.isError ? (
          <Txt s={14} c={C.noText} onPress={() => void check.refetch()} accessibilityRole="button">
            Couldn't check this. Tap to try again.
          </Txt>
        ) : c?.ok ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <Icon name="check" size={20} color={C.yes} />
            <Txt s={14} c={C.text2} style={{ flex: 1 }}>{`Content check passed · visible to ${SEEN_BY[d.visibility]}`}</Txt>
          </View>
        ) : (
          <Txt s={14} c={C.noText}>
            {c?.reason || "This market can't be opened as written."}
          </Txt>
        )}
        {error ? (
          <Txt s={14} c={C.noText}>
            {error}
          </Txt>
        ) : null}

        <Spacer />
        <BigBtn label={c ? `Open market · ${usd(c.total, { dp: 0 })}` : "Open market"} disabled={!c?.ok} loading={busy} onPress={() => void submit()} />
      </FormBody>
    </Screen>
  );
}
