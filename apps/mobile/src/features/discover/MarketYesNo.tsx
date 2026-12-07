/** 09 Market · Yes/No (also crew markets, with the footer the phase needs, and Quick rounds: UP / DOWN + countdown). */
import React from "react";
import { Platform, Pressable, ScrollView, Share, View, useWindowDimensions } from "react-native";
import type { ChartRange, EventDetail } from "@forefi/shared-types";
import { C, sideText } from "@/ui/theme";
import { Avatar, Btn, DemoTag, RoundBtn, Tag, Txt, goBack, useBottomPad, useTopPad } from "@/ui/kit";
import { Icon } from "@/ui/icons";
import { LineChart, MarketIcon, SolidSide } from "@/ui/market";
import { api } from "@/lib/api";
import { K, queryClient, useChart, useUnderlying } from "@/lib/queries";
import { RulesCard } from "@/features/create/RulesCard";
import { BestPriceSheet, hasPrices } from "./BestPriceSheet";
import { UnderlyingCard } from "./UnderlyingCard";
import { day, left } from "@/lib/format";
import { FriendsRow, YN, capital, go, toChat, toTrade, upColor } from "./shared";
import { countdown, useNow } from "./RoundCard";

const RANGES: { key: ChartRange; label: string; words: string }[] = [
  { key: "1H", label: "1H", words: "this hour" },
  { key: "1D", label: "1D", words: "today" },
  { key: "1W", label: "1W", words: "this week" },
  { key: "1M", label: "1M", words: "this month" },
  { key: "ALL", label: "All", words: "all time" },
];

async function shareEvent(title: string) {
  try {
    if (Platform.OS === "web") {
      const nav = (globalThis as { navigator?: { share?: (d: { title: string; text: string; url?: string }) => Promise<void> } }).navigator;
      const url = (globalThis as { location?: { href?: string } }).location?.href;
      if (nav?.share) await nav.share({ title, text: title, url });
    } else await Share.share({ message: title });
  } catch {
    /* dismissed */
  }
}

/** Card row with a leading bolt and a chevron ("Best price · 4 markets"). */
function InfoRow({ label, onPress }: { label: string; onPress?: () => void }) {
  return (
    <Pressable accessibilityRole={onPress ? "button" : "text"} accessibilityLabel={label} disabled={!onPress} onPress={onPress} style={({ pressed }) => ({ backgroundColor: C.card, borderRadius: 18, paddingVertical: 14, paddingHorizontal: 16, flexDirection: "row", alignItems: "center", gap: 12, opacity: pressed ? 0.8 : 1 })}>
      <Icon name="bolt" size={22} color={C.purpleText} />
      <View style={{ flex: 1, gap: 2 }}>
        <Txt s={15} w="semi">
          {label}
        </Txt>
      </View>
      {onPress ? <Icon name="chevron" size={18} color={C.muted} /> : null}
    </Pressable>
  );
}

export function MarketYesNo({ event }: { event: EventDetail }) {
  const top = useTopPad();
  const bottom = useBottomPad(30);
  const { width } = useWindowDimensions();
  const [range, setRange] = React.useState<ChartRange>("1W");
  const chart = useChart(event.id, range);
  const [bestOpen, setBestOpen] = React.useState(false);

  const round = event.round ?? null;
  // A round's big number and chart follow the UP side (its market may not be the first one).
  const market = (round && event.markets.find((m) => m.id === round.up.marketId)) || event.markets[0];
  const crew = event.crewInfo ?? null;
  const priceFeed = crew?.settledByData?.kind === "price_feed";
  const underlying = useUnderlying(event.id, range, priceFeed);
  const now = useNow(round ? 1000 : 60_000);
  const roundLeft = round ? new Date(round.closesAt).getTime() - now : 0;
  const tradable = event.status === "open" && (market?.status ?? "open") === "open" && (!crew || crew.phase === "trading") && (!round || roundLeft > 0);
  const chance = market ? (round && round.up.outcome === "no" ? 100 - market.chance : market.chance) : null;
  const series = chart.data?.series.find((s) => s.marketId === market?.id) ?? chart.data?.series[0];
  const words = RANGES.find((r) => r.key === range)?.words ?? "";
  const change = chart.data?.changePct;
  const result = market?.result ?? null;

  const toggleWatch = async () => {
    const next = !event.watching;
    const set = (v: boolean) => queryClient.setQueryData<EventDetail>(K.event(event.id), (e) => (e ? { ...e, watching: v } : e));
    set(next);
    try {
      await api.watch(event.id, next);
    } catch {
      set(!next);
    }
  };

  // What sits next to the big chance: the move over the range, or how it ended.
  let side: React.ReactNode = null;
  if (event.status === "resolved" && result) {
    const upWon = round ? result === round.up.outcome : null;
    side = (
      <Txt s={15} w="semi" c={sideText(upWon === null ? result : upWon ? "yes" : "no")}>
        {upWon === null ? YN(result) : upWon ? "UP" : "DOWN"} won
      </Txt>
    );
  } else if (event.status === "cancelled") {
    side = (
      <Txt s={15} w="semi" c={C.muted}>
        Cancelled
      </Txt>
    );
  } else if (event.status !== "open") {
    side = (
      <Txt s={15} w="semi" c={C.muted}>
        Ended
      </Txt>
    );
  } else if (change != null) {
    side = (
      <Txt s={15} w="semi" c={upColor(change >= 0)}>
        {change >= 0 ? "▲" : "▼"} {Math.round(Math.abs(change))}% {words}
      </Txt>
    );
  }

  let footer: React.ReactNode;
  if (crew && crew.phase === "awaiting_result" && crew.canResolve) {
    footer = <Btn label="Pick the answer" h={58} r={18} onPress={() => go(`/resolve/${encodeURIComponent(crew.marketId)}`)} style={{ flex: 1 }} />;
  } else if (crew && crew.phase === "proposed" && crew.proposedOutcome) {
    footer = (
      <View style={{ flex: 1, minHeight: 58, flexDirection: "row", alignItems: "center", gap: 10 }}>
        <Txt s={15} c={C.text2} style={{ flex: 1 }}>
          <Txt s={15} w="semi">
            {crew.creator.handle}
          </Txt>{" "}
          says{" "}
          <Txt s={15} w="semi" c={sideText(crew.proposedOutcome)}>
            {YN(crew.proposedOutcome)}
          </Txt>
          {crew.disputeDeadline ? ` · ${left(crew.disputeDeadline)}` : ""}
        </Txt>
        {crew.canDispute ? <Btn label="Dispute" kind="muted" h={44} onPress={() => go(`/dispute/${encodeURIComponent(crew.marketId)}`)} style={{ paddingHorizontal: 18 }} /> : null}
      </View>
    );
  } else if (round) {
    // Same footer, renamed: UP on the YES colours, DOWN on the NO colours, each to its own market + outcome (as the Buy sheet).
    footer = (
      <View pointerEvents={tradable ? "auto" : "none"} accessibilityState={{ disabled: !tradable }} style={{ flex: 1, flexDirection: "row", gap: 10, opacity: tradable ? 1 : 0.45 }}>
        <SolidSide outcome="yes" label="UP" price={round.up.price} onPress={() => toTrade(round.up.marketId, round.up.outcome, undefined, event.id)} />
        <SolidSide outcome="no" label="DOWN" price={round.down.price} onPress={() => toTrade(round.down.marketId, round.down.outcome, undefined, event.id)} />
      </View>
    );
  } else {
    footer = (
      <View pointerEvents={tradable ? "auto" : "none"} accessibilityState={{ disabled: !tradable }} style={{ flex: 1, flexDirection: "row", gap: 10, opacity: tradable ? 1 : 0.45 }}>
        <SolidSide outcome="yes" price={market?.yesPrice ?? null} onPress={() => market && toTrade(market.id, "yes", undefined, event.id)} />
        <SolidSide outcome="no" price={market?.noPrice ?? null} onPress={() => market && toTrade(market.id, "no", undefined, event.id)} />
      </View>
    );
  }

  const top1 = event.topComment;

  return (
    <>
      <View style={{ paddingTop: top, paddingHorizontal: 16, paddingBottom: 8, flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <RoundBtn icon="back" label="Back" onPress={() => goBack("/")} />
        <View style={{ flexDirection: "row", gap: 8 }}>
          <RoundBtn icon="share" label="Share" onPress={() => void shareEvent(event.title)} />
          <RoundBtn label={event.watching ? "Stop watching" : "Watch"} onPress={() => void toggleWatch()}>
            <Icon name="star" color={event.watching ? C.purple : C.text} filled={event.watching} />
          </RoundBtn>
        </View>
      </View>

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingTop: 8, paddingHorizontal: 20, paddingBottom: 16, gap: 16 }} showsVerticalScrollIndicator={false}>
        <View style={{ flexDirection: "row", gap: 8 }}>
          <Tag label={capital(event.category)} />
          {round ? <Tag label={roundLeft > 0 ? `Ends in ${countdown(roundLeft)}` : "Closed"} /> : event.closeTime ? <Tag label={`Ends ${day(event.closeTime)}`} /> : null}
          {event.demo ? <DemoTag /> : null}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
          <MarketIcon imageUrl={event.imageUrl} category={event.category} size={60} scene={event.crew ? event.id : null} title={event.title} />
          <Txt w="display" s={24} lh={1.15} accessibilityRole="header" style={{ flex: 1, letterSpacing: -0.5 }}>
            {event.title}
          </Txt>
        </View>

        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 10 }}>
          <Txt w="display" s={48} style={{ letterSpacing: -1.5 }}>
            {chance !== null ? `${chance}%` : "—"}
          </Txt>
          {side}
        </View>

        {series && series.points.length > 1 ? (
          // Crew markets: sparse points (one per trade), placed by time and held until the next trade.
          <LineChart series={[{ color: C.yes, points: series.points }]} width={width - 40} height={120} label={`Chance of ${round ? "UP" : "YES"} ${words}`} timeX={event.crew} step={event.crew} lo={event.crew ? 0 : undefined} hi={event.crew ? 100 : undefined} />
        ) : chart.isPending ? (
          <View style={{ height: 120, borderRadius: 16, backgroundColor: C.line }} />
        ) : (
          <View style={{ height: 120, borderRadius: 16, borderWidth: 1, borderColor: C.line, alignItems: "center", justifyContent: "center", paddingHorizontal: 24 }}>
            <Txt s={14} c={C.muted} center>
              {event.status === "open" ? "The chart starts with the first trades." : `No trades ${words}.`}
            </Txt>
          </View>
        )}

        <View style={{ flexDirection: "row", gap: 6 }}>
          {RANGES.map((r) => {
            const on = r.key === range;
            return (
              <Pressable key={r.key} accessibilityRole="button" accessibilityLabel={`Chart ${r.words}`} accessibilityState={{ selected: on }} hitSlop={{ top: 8, bottom: 8 }} onPress={() => setRange(r.key)} style={{ paddingVertical: 8, paddingHorizontal: 13, borderRadius: 10, backgroundColor: on ? C.cardHi : "transparent" }}>
                <Txt s={14} w="semi" c={on ? C.text : C.muted}>
                  {r.label}
                </Txt>
              </Pressable>
            );
          })}
        </View>

        {priceFeed && underlying.data && (tradable || underlying.data.points.length >= 2) ? <UnderlyingCard data={underlying.data} width={width - 40} live={tradable} /> : null}

        {crew && crew.phase === "trading" ? (
          <InfoRow label="Back this market" onPress={() => go(`/liquidity/${encodeURIComponent(crew.marketId)}`)} />
        ) : crew ? null : (
          <InfoRow label={event.sources > 1 ? `Best price · ${event.sources} markets` : "Best price"} onPress={hasPrices(market) ? () => setBestOpen(true) : undefined} />
        )}

        {crew ? (
          <View style={{ gap: 8 }}>
            <Txt s={15} w="semi" accessibilityRole="header">
              Rules
            </Txt>
            <RulesCard settledBy={crew.settledByData} tradingStops={crew.tradingStops} resultBy={crew.resultBy} fullText={event.rules} fallbackSource={crew.settledBy} />
          </View>
        ) : null}

        {event.friendsIn && event.friendsIn.count > 0 ? <FriendsRow friends={event.friendsIn} multi={false} /> : null}

        <View style={{ borderTopWidth: 1, borderTopColor: C.line, paddingTop: 14, gap: 10 }}>
          <Pressable accessibilityRole="button" accessibilityLabel={`Chat, ${event.commentCount}`} hitSlop={{ top: 12, bottom: 12 }} onPress={() => toChat(event.id)} style={{ alignSelf: "flex-start" }}>
            <Txt s={15} w="semi">
              Chat · {event.commentCount}
            </Txt>
          </Pressable>
          {top1 ? (
            <Pressable accessibilityRole="button" accessibilityLabel={`${top1.user.handle}: ${top1.body}`} onPress={() => toChat(event.id)} style={{ flexDirection: "row", gap: 10 }}>
              <Avatar user={top1.user} size={32} fs={13} />
              <View style={{ flex: 1 }}>
                <Txt s={14} lh={1.4}>
                  <Txt s={14} w="semi">
                    {top1.user.handle}
                  </Txt>
                  {top1.stake ? (
                    <Txt s={13} w="semi" c={sideText(top1.stake.outcome)}>
                      {" "}
                      {YN(top1.stake.outcome)}
                    </Txt>
                  ) : null}
                </Txt>
                <Txt s={14} lh={1.4} c={C.text2}>
                  {top1.body}
                </Txt>
              </View>
            </Pressable>
          ) : null}
        </View>
      </ScrollView>

      <View style={{ paddingTop: 12, paddingHorizontal: 16, paddingBottom: bottom, borderTopWidth: 1, borderTopColor: C.line, flexDirection: "row", gap: 10 }}>{footer}</View>
      <BestPriceSheet visible={bestOpen} market={market} sources={event.sources} onClose={() => setBestOpen(false)} />
    </>
  );
}
