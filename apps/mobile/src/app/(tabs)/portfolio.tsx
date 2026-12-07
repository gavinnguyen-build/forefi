/** 14 Portfolio (tab). */
import React from "react";
import { Pressable, RefreshControl, ScrollView, View } from "react-native";
import { router } from "expo-router";
import type { Category, Outcome } from "@forefi/shared-types";
import { C, sideText } from "@/ui/theme";
import { Btn, EmptyCard, Fi, SkeletonRow, Tabs, Txt, useTopPad } from "@/ui/kit";
import { MarketIcon } from "@/ui/market";
import { usePortfolio } from "@/lib/queries";
import { pct, shares, usd, usdCompact } from "@/lib/format";
import { rowTitle, sideLabel } from "@/features/trade/flow";

type Tab = "open" | "settled" | "made";

function Row({
  title,
  imageUrl,
  category,
  sub,
  right,
  rightSub,
  rightSubColor,
  onPress,
  label,
}: {
  title: string;
  imageUrl?: string | null;
  category: Category;
  sub: React.ReactNode;
  right: string;
  rightSub?: string;
  rightSubColor?: string;
  onPress: () => void;
  label: string;
}) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} style={({ pressed }) => ({ backgroundColor: C.card, borderRadius: 18, padding: 14, flexDirection: "row", alignItems: "center", gap: 12, opacity: pressed ? 0.8 : 1 })}>
      <MarketIcon imageUrl={imageUrl} category={category} size={40} title={title} />
      <View style={{ flex: 1, gap: 6 }}>
        <Txt s={14} w="semi" lh={1.35}>
          {title}
        </Txt>
        {sub}
      </View>
      {rightSub ? (
        <View style={{ alignItems: "flex-end", gap: 4 }}>
          <Txt s={15} w="bold">
            {right}
          </Txt>
          <Txt s={13} w="semi" c={rightSubColor}>
            {rightSub}
          </Txt>
        </View>
      ) : (
        <Txt s={15} w="bold">
          {right}
        </Txt>
      )}
    </Pressable>
  );
}

function Held({ outcome, amount }: { outcome: Outcome; amount: string }) {
  return (
    <Txt s={13} c={C.muted}>
      <Txt s={13} w="bold" c={sideText(outcome)}>
        {sideLabel(outcome)}
      </Txt>{" "}
      · {shares(amount)} shares
    </Txt>
  );
}

export default function Portfolio() {
  const top = useTopPad();
  const q = usePortfolio();
  const [tab, setTab] = React.useState<Tab>("open");
  const [pulling, setPulling] = React.useState(false);
  const p = q.data;

  const refresh = async () => {
    setPulling(true);
    try {
      await q.refetch();
    } finally {
      setPulling(false);
    }
  };

  const up = p ? BigInt(p.pnl) >= 0n : true;
  const openCount = p ? p.open.length + p.pending.length : 0;
  const explore = () => router.navigate("/explore" as never);
  const empty = <EmptyCard title="Nothing yet" action="Find a market" onAction={explore} />;

  return (
    <View style={{ flex: 1, backgroundColor: C.night }}>
      <View style={{ paddingTop: top, paddingHorizontal: 20, gap: 16 }}>
        <Txt w="display" s={28} accessibilityRole="header">
          Portfolio
        </Txt>
        {p ? (
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: 10 }}>
            <Txt w="display" s={44} lh={1}>
              {usd(p.value)}
            </Txt>
            <Txt s={15} w="semi" c={up ? C.yes : C.noText}>
              {usd(p.pnl, { sign: true })}
            </Txt>
          </View>
        ) : (
          <View style={{ width: 180, height: 44, borderRadius: 12, backgroundColor: C.cardHi }} />
        )}
        {p?.winBanner ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`You won ${usd(p.winBanner.pnl, { trimZero: true })}. View`}
            onPress={() => router.push(`/settled/${p.winBanner!.id}` as never)}
            style={{ backgroundColor: C.yesTint, borderRadius: 18, paddingVertical: 12, paddingHorizontal: 14, flexDirection: "row", alignItems: "center", gap: 12 }}
          >
            <Fi w={52} />
            <Txt s={15} w="semi" style={{ flex: 1 }}>
              You won {usd(p.winBanner.pnl, { trimZero: true })} · in your balance
            </Txt>
            <View style={{ height: 36, paddingHorizontal: 16, borderRadius: 12, backgroundColor: C.yes, alignItems: "center", justifyContent: "center" }}>
              <Txt s={14} w="bold" c={C.night}>
                View
              </Txt>
            </View>
          </Pressable>
        ) : null}
        <Tabs<Tab>
          items={[
            { key: "open", label: p ? `Open · ${openCount}` : "Open" },
            { key: "settled", label: "Settled" },
            { key: "made", label: "Made by me" },
          ]}
          value={tab}
          onChange={setTab}
          size={15}
          border
          pad={10}
        />
      </View>

      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingTop: 12, paddingHorizontal: 20, paddingBottom: 20, gap: 10 }}
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={pulling} onRefresh={() => void refresh()} tintColor={C.purpleText} colors={[C.purple]} progressBackgroundColor={C.card} />}
      >
        {!p ? (
          q.isError ? (
            <View style={{ backgroundColor: C.card, borderRadius: 22, paddingVertical: 28, paddingHorizontal: 20, alignItems: "center", gap: 12 }}>
              <Fi w={130} />
              <Txt s={15} c={C.text2} center>
                Can't load your bets right now.
              </Txt>
              <Btn label="Try again" h={50} fs={16} onPress={() => void q.refetch()} style={{ alignSelf: "stretch" }} />
            </View>
          ) : (
            [0, 1, 2, 3].map((i) => (
              <View key={i} style={{ backgroundColor: C.card, borderRadius: 18, paddingHorizontal: 14, paddingVertical: 2 }}>
                <SkeletonRow />
              </View>
            ))
          )
        ) : tab === "open" ? (
          openCount === 0 ? (
            empty
          ) : (
            <>
              {p.open.map((r) => {
                const title = rowTitle(r);
                return (
                  <Row
                    key={`${r.marketId}:${r.outcome}`}
                    title={title}
                    label={`${title}, ${sideLabel(r.outcome)}, ${usd(r.value)}`}
                    imageUrl={r.imageUrl}
                    category={r.category}
                    sub={<Held outcome={r.outcome} amount={r.shares} />}
                    right={usd(r.value)}
                    rightSub={pct(r.pnlPct, { sign: true, dp: 1 })}
                    rightSubColor={r.pnlPct >= 0 ? C.yes : C.noText}
                    onPress={() => router.push(`/sell?marketId=${encodeURIComponent(r.marketId)}&outcome=${r.outcome}&eventId=${encodeURIComponent(r.eventId)}` as never)}
                  />
                );
              })}
              {p.pending.map((o) => {
                const title = rowTitle(o);
                return (
                  <Row
                    key={o.id}
                    title={title}
                    label={`${title}, placing your bet`}
                    imageUrl={o.imageUrl}
                    category={o.category}
                    sub={
                      <Txt s={13} w="semi" c={C.purpleText}>
                        Placing your bet…
                      </Txt>
                    }
                    right={usd(o.usd)}
                    onPress={() => router.push(`/order/${o.id}` as never)}
                  />
                );
              })}
            </>
          )
        ) : tab === "settled" ? (
          p.settled.length === 0 ? (
            empty
          ) : (
            p.settled.map((r) => {
              const title = rowTitle(r);
              return (
                <Row
                  key={r.id}
                  title={title}
                  label={`${title}, ${r.won ? "won" : "lost"} ${usd(r.pnl, { sign: true })}`}
                  imageUrl={r.imageUrl}
                  category={r.category}
                  sub={<Held outcome={r.outcome} amount={r.shares} />}
                  right={usd(r.pnl, { sign: true })}
                  rightSub={r.won ? "Won" : "Lost"}
                  rightSubColor={r.won ? C.yes : C.noText}
                  onPress={() => router.push(`/settled/${r.id}` as never)}
                />
              );
            })
          )
        ) : p.made.length === 0 ? (
          empty
        ) : (
          p.made.map((r) => (
            <Row
              key={r.marketId}
              title={r.title}
              label={`${r.title}, ${r.chance}% chance`}
              imageUrl={r.imageUrl}
              category="crew"
              sub={
                <Txt s={13} c={C.muted}>
                  {usdCompact(r.traded)} traded · {usd(r.feesEarned)} fees
                </Txt>
              }
              right={`${Math.round(r.chance)}%`}
              onPress={() => router.push(`/event/${r.eventId}` as never)}
            />
          ))
        )}
      </ScrollView>
    </View>
  );
}
