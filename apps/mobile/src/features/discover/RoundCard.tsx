/**
 * Quick round card (Jupiter Forecast 5 / 15-minute up-or-down), built from canvas pieces:
 * the feed card (06), the icon tile, a Fredoka number (the countdown, where cards show the chance)
 * and the tinted side buttons — UP on the YES colours, DOWN on the NO colours.
 */
import React from "react";
import { Pressable, View } from "react-native";
import type { EventCard, RoundInfo } from "@forefi/shared-types";
import { C } from "@/ui/theme";
import { Txt } from "@/ui/kit";
import { MarketIcon, TintSide } from "@/ui/market";
import { toEvent, toTrade } from "./shared";

/** Re-renders every second while mounted. */
export function useNow(ms = 1000): number {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** 161 s → "2:41"; over an hour → "1:02:41". */
export function countdown(msLeft: number): string {
  const s = Math.max(0, Math.ceil(msLeft / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

export const roundName = (r: RoundInfo) => `${r.asset} · ${r.durationMin} min`;

export function RoundCard({ event, compact }: { event: EventCard; compact?: boolean }) {
  const r = event.round;
  const now = useNow();
  if (!r) return null;
  const left = new Date(r.closesAt).getTime() - now;
  const open = left > 0;
  const name = roundName(r);
  return (
    <View style={{ backgroundColor: C.card, borderRadius: compact ? 18 : 22, padding: compact ? 14 : 16, gap: 12 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={`${name}, ${open ? `${countdown(left)} left` : "closed"}`} onPress={() => toEvent(event.id)} style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 12, opacity: pressed ? 0.8 : 1 })}>
        <MarketIcon imageUrl={event.imageUrl} category={event.category} size={40} title={event.title} />
        <View style={{ flex: 1, gap: 2 }}>
          <Txt s={15} w="semi" numberOfLines={1}>
            {name}
          </Txt>
          <Txt s={12} c={C.muted} numberOfLines={1}>
            {event.title}
          </Txt>
        </View>
        {open ? (
          <Txt w="display" s={compact ? 20 : 26} accessibilityLiveRegion="none">
            {countdown(left)}
          </Txt>
        ) : (
          <Txt s={13} w="semi" c={C.muted}>
            Closed
          </Txt>
        )}
      </Pressable>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <TintSide outcome="yes" label="UP" price={r.up.price} inline={compact} h={compact ? 40 : 52} disabled={!open} onPress={() => toTrade(r.up.marketId, r.up.outcome, undefined, event.id)} />
        <TintSide outcome="no" label="DOWN" price={r.down.price} inline={compact} h={compact ? 40 : 52} disabled={!open} onPress={() => toTrade(r.down.marketId, r.down.outcome, undefined, event.id)} />
      </View>
    </View>
  );
}
