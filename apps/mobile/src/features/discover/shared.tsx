/** Helpers shared by the discover screens (feed, explore, search, market, chat, notifications). */
import React from "react";
import { Pressable, View } from "react-native";
import { router } from "expo-router";
import type { EventCard, MarketLite, Outcome } from "@forefi/shared-types";
import { C } from "@/ui/theme";
import { AvatarStack, Btn, DemoTag, Txt, hair } from "@/ui/kit";
import { MarketIcon } from "@/ui/market";
import { delta } from "@/lib/format";

// ───────────── navigation ─────────────
export const go = (path: string) => router.push(path as never);
export const toEvent = (id: string) => go(`/event/${encodeURIComponent(id)}`);
export const toChat = (id: string) => go(`/event/${encodeURIComponent(id)}/chat`);
export const toUser = (id: string) => go(`/user/${encodeURIComponent(id)}`);
/** `eventId` lets the Buy sheet show the market's minimum and a Quick round's UP / DOWN. */
export const toTrade = (marketId: string, outcome: Outcome, copiedFrom?: string, eventId?: string) =>
  go(`/trade?marketId=${encodeURIComponent(marketId)}&outcome=${outcome}${copiedFrom ? `&copiedFrom=${encodeURIComponent(copiedFrom)}` : ""}${eventId ? `&eventId=${encodeURIComponent(eventId)}` : ""}`);

// ───────────── data ─────────────
/** Yes/No: the single market. Many answers: the leading one. */
export const lead = (e: EventCard): MarketLite | undefined => e.markets[0];
export const upColor = (up: boolean) => (up ? C.yes : C.noText);
export const YN = (o: Outcome) => (o === "yes" ? "YES" : "NO");
export const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = React.useState(value);
  React.useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

// ───────────── pieces ─────────────
/** Failure: one short line and a retry. */
export function Retry({ line = "Couldn't load this.", onRetry }: { line?: string; onRetry: () => void }) {
  return (
    <View style={{ paddingVertical: 28, alignItems: "center", gap: 12 }}>
      <Txt s={15} c={C.text2} center>
        {line}
      </Txt>
      <Btn label="Try again" kind="muted" h={44} onPress={onRetry} style={{ paddingHorizontal: 20 }} />
    </View>
  );
}

/**
 * Market list row (07 Explore, 08 Search): icon 44, title, chance.
 * Explore shows the bare ▲▼ delta under the chance; Search shows a sub-line under the title.
 */
export function EventRow({ event, sub, showDelta, last, iconR }: { event: EventCard; sub?: string; showDelta?: boolean; last?: boolean; iconR?: number }) {
  const m = lead(event);
  const d = m ? delta(m.change24h, true) : null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${event.title}, ${m ? `${m.chance}%` : ""}`}
      onPress={() => toEvent(event.id)}
      style={({ pressed }) => [{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12, opacity: pressed ? 0.7 : 1 }, last ? null : hair]}
    >
      <MarketIcon imageUrl={event.imageUrl} category={event.category} size={44} r={iconR} scene={event.crew ? event.id : null} title={event.title} />
      {sub === undefined && !event.demo ? (
        <Txt s={15} w="semi" lh={1.35} style={{ flex: 1 }}>
          {event.title}
        </Txt>
      ) : sub === undefined ? (
        <View style={{ flex: 1, gap: 4 }}>
          <Txt s={15} w="semi" lh={1.35}>
            {event.title}
          </Txt>
          <DemoTag />
        </View>
      ) : (
        <View style={{ flex: 1, gap: 3 }}>
          <Txt s={15} w="semi" lh={1.35}>
            {event.title}
          </Txt>
          {sub ? (
            <Txt s={13} c={C.muted}>
              {sub}
            </Txt>
          ) : null}
          {event.demo ? <DemoTag /> : null}
        </View>
      )}
      {showDelta ? (
        <View style={{ alignItems: "flex-end", gap: 2 }}>
          <Txt w="display" s={20}>
            {m ? `${m.chance}%` : "—"}
          </Txt>
          {d && !d.zero ? (
            <Txt s={13} w="semi" c={upColor(d.up)}>
              {d.text}
            </Txt>
          ) : null}
        </View>
      ) : (
        <Txt w="display" s={20}>
          {m ? `${m.chance}%` : "—"}
        </Txt>
      )}
    </Pressable>
  );
}

/** "7 friends hold YES" (09) / "4 friends on Arsenal" (10) / "9 friends in" (06). */
export function friendsWords(f: NonNullable<EventCard["friendsIn"]>, multi: boolean): { who: string; rest: string } {
  const one = f.count === 1;
  const who = `${f.count} ${one ? "friend" : "friends"}`;
  if (multi && f.answer) return { who, rest: ` on ${f.answer}` };
  if (f.outcome) return { who, rest: ` ${one ? "holds" : "hold"} ${YN(f.outcome)}` };
  return { who, rest: " in" };
}

/** Avatars (28, ringed in the screen colour) + "7 friends hold YES". */
export function FriendsRow({ friends, multi, size = 13, flex }: { friends: NonNullable<EventCard["friendsIn"]>; multi: boolean; size?: number; flex?: boolean }) {
  const w = friendsWords(friends, multi);
  return (
    <View style={[{ flexDirection: "row", alignItems: "center", gap: 10 }, flex ? { flex: 1 } : null]}>
      <AvatarStack users={friends.avatars} size={28} ring={C.night} />
      <Txt s={size} c={C.text2} style={flex ? { flex: 1 } : undefined}>
        <Txt s={size} w="semi">
          {w.who}
        </Txt>
        {w.rest}
      </Txt>
    </View>
  );
}
