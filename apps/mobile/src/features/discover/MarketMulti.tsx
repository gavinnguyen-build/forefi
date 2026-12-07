/** 10 Market · many answers. */
import React from "react";
import { Pressable, ScrollView, View, useWindowDimensions } from "react-native";
import type { EventDetail, MarketLite, Outcome } from "@forefi/shared-types";
import { C, SERIES_COLORS, sideText, sideTint } from "@/ui/theme";
import { DemoTag, RoundBtn, Txt, goBack, useBottomPad, useTopPad } from "@/ui/kit";
import { LineChart, MarketIcon } from "@/ui/market";
import { useChart } from "@/lib/queries";
import { cents, day } from "@/lib/format";
import { FriendsRow, toChat, toTrade } from "./shared";

/** Answers shown before "Show N more", as on the canvas. */
const SHOWN = 4;

function SideBtn({ outcome, label, a11y, disabled, onPress }: { outcome: Outcome; label: string; a11y: string; disabled: boolean; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={a11y} accessibilityState={{ disabled }} disabled={disabled} hitSlop={{ top: 4, bottom: 4 }} onPress={onPress} style={({ pressed }) => ({ height: 40, paddingHorizontal: 14, borderRadius: 12, backgroundColor: sideTint(outcome), alignItems: "center", justifyContent: "center", opacity: disabled ? 0.45 : pressed ? 0.8 : 1 })}>
      <Txt s={14} w="bold" c={sideText(outcome)}>
        {label}
      </Txt>
    </Pressable>
  );
}

function AnswerRow({ m, color, open, eventId }: { m: MarketLite; color: string; open: boolean; eventId: string }) {
  const off = !open || m.status !== "open";
  return (
    <View style={{ backgroundColor: C.card, borderRadius: 16, paddingVertical: 12, paddingHorizontal: 14, flexDirection: "row", alignItems: "center", gap: 12 }}>
      <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: color }} />
      <Txt s={16} w="semi" style={{ flex: 1 }} numberOfLines={2}>
        {m.title}
      </Txt>
      <Txt w="display" s={20}>
        {m.chance}%
      </Txt>
      <SideBtn outcome="yes" label={`Yes ${cents(m.yesPrice)}`} a11y={`${m.title}, Yes ${cents(m.yesPrice)}`} disabled={off} onPress={() => toTrade(m.id, "yes", undefined, eventId)} />
      <SideBtn outcome="no" label="No" a11y={`${m.title}, No ${cents(m.noPrice)}`} disabled={off} onPress={() => toTrade(m.id, "no", undefined, eventId)} />
    </View>
  );
}

export function MarketMulti({ event }: { event: EventDetail }) {
  const top = useTopPad();
  const bottom = useBottomPad(30);
  const { width } = useWindowDimensions();
  const [all, setAll] = React.useState(false);
  const chart = useChart(event.id, "1M");

  const colorOf = (m: MarketLite, i: number): string => m.color ?? chart.data?.series.find((s) => s.marketId === m.id)?.color ?? SERIES_COLORS[i % SERIES_COLORS.length] ?? C.yes;
  const shown = all ? event.markets : event.markets.slice(0, SHOWN);
  const more = event.markets.length - SHOWN;
  const lines = (chart.data?.series ?? []).filter((s) => s.points.length > 1).map((s) => ({ color: s.color, points: s.points }));

  return (
    <>
      <View style={{ paddingTop: top, paddingHorizontal: 16, paddingBottom: 8, flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <RoundBtn icon="back" label="Back" onPress={() => goBack("/explore")} />
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {event.demo ? <DemoTag /> : null}
          {event.closeTime ? (
            <View style={{ paddingVertical: 6, paddingHorizontal: 12, borderRadius: 12, backgroundColor: C.card }}>
              <Txt s={13} w="semi" c={C.text2}>
                Ends {day(event.closeTime)}
              </Txt>
            </View>
          ) : null}
        </View>
      </View>

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingTop: 8, paddingHorizontal: 20, paddingBottom: 16, gap: 16 }} showsVerticalScrollIndicator={false}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
          <MarketIcon imageUrl={event.imageUrl} category={event.category} size={60} r={15} scene={event.crew ? event.id : null} title={event.title} />
          <Txt w="display" s={24} lh={1.15} accessibilityRole="header" style={{ flex: 1 }}>
            {event.title}
          </Txt>
        </View>

        {lines.length > 0 ? <LineChart series={lines} width={width - 40} height={84} label="Chances over the past month" /> : <View style={{ height: 84, borderRadius: 16, backgroundColor: chart.isPending ? C.line : "transparent" }} />}

        <View style={{ gap: 8 }}>
          {shown.map((m, i) => (
            <AnswerRow key={m.id} m={m} color={colorOf(m, i)} open={event.status === "open"} eventId={event.id} />
          ))}
        </View>

        {!all && more > 0 ? (
          <Pressable accessibilityRole="button" accessibilityLabel={`Show ${more} more`} onPress={() => setAll(true)} style={{ height: 44, borderRadius: 14, alignItems: "center", justifyContent: "center" }}>
            <Txt s={15} w="semi" c={C.purpleText}>
              Show {more} more
            </Txt>
          </Pressable>
        ) : null}
      </ScrollView>

      <View style={{ paddingTop: 12, paddingHorizontal: 20, paddingBottom: bottom, borderTopWidth: 1, borderTopColor: C.line, flexDirection: "row", alignItems: "center", gap: 10 }}>
        {event.friendsIn && event.friendsIn.count > 0 ? <FriendsRow friends={event.friendsIn} multi size={14} flex /> : <View style={{ flex: 1 }} />}
        <Pressable accessibilityRole="button" accessibilityLabel={`Chat, ${event.commentCount}`} hitSlop={{ top: 14, bottom: 14, left: 8, right: 8 }} onPress={() => toChat(event.id)}>
          <Txt s={14} w="semi" c={C.purpleText}>
            Chat · {event.commentCount}
          </Txt>
        </Pressable>
      </View>
    </>
  );
}
