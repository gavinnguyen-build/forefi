/** 07 Explore. */
import React from "react";
import { FlatList, Pressable, RefreshControl, ScrollView, View } from "react-native";
import type { Category, EventCard } from "@forefi/shared-types";
import { C } from "@/ui/theme";
import { AvatarFace, EmptyCard, Pill, Screen, SkeletonRow, Txt, useTopPad } from "@/ui/kit";
import { Icon } from "@/ui/icons";
import { Cover, TintSide } from "@/ui/market";
import { useEvents, useRounds } from "@/lib/queries";
import { count, day } from "@/lib/format";
import { EventRow, Retry, go, lead, toEvent, toTrade } from "@/features/discover/shared";
import { RoundCard } from "@/features/discover/RoundCard";

const PILLS: { key: Category; label: string }[] = [
  { key: "trending", label: "Trending" },
  { key: "sports", label: "Sports" },
  { key: "crypto", label: "Crypto" },
  { key: "politics", label: "Politics" },
  { key: "crew", label: "Crew" },
];

/** Rows shown before the "From your crew" section, as on the canvas. */
const ROWS_BEFORE_CREW = 3;
/** Quick rounds shown in their section (soonest close first). */
const ROUNDS_SHOWN = 3;

type Item =
  | { t: "row"; e: EventCard; gapTop?: boolean }
  | { t: "crewHead" }
  | { t: "crew"; e: EventCard; first: boolean }
  | { t: "roundsHead" }
  | { t: "round"; e: EventCard; first: boolean };

function CrewCard({ event, first }: { event: EventCard; first: boolean }) {
  const m = lead(event);
  const who = [event.creator?.handle, event.closeTime ? `ends ${day(event.closeTime)}` : null].filter(Boolean).join(" · ");
  return (
    <View style={{ backgroundColor: C.card, borderRadius: 18, padding: 14, gap: 12, marginTop: first ? 0 : 8 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={event.title} onPress={() => toEvent(event.id)} style={({ pressed }) => ({ gap: 12, opacity: pressed ? 0.85 : 1 })}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View style={{ width: 22, height: 22, borderRadius: 11, backgroundColor: event.creator?.avatarColor ?? C.cardHi, overflow: "hidden" }}>{event.creator ? <AvatarFace user={event.creator} size={22} /> : null}</View>
          <Txt s={13} c={C.text2} numberOfLines={1} style={{ flex: 1 }}>
            {who}
          </Txt>
        </View>
        <Cover imageUrl={event.imageUrl} h={96} seed={event.id} category={event.category} title={event.title} />
        <Txt s={15} w="semi" lh={1.35}>
          {event.title}
        </Txt>
      </Pressable>
      {m ? (
        <View style={{ flexDirection: "row", gap: 8 }}>
          <TintSide inline h={40} outcome="yes" price={m.yesPrice} onPress={() => toTrade(m.id, "yes", undefined, event.id)} />
          <TintSide inline h={40} outcome="no" price={m.noPrice} onPress={() => toTrade(m.id, "no", undefined, event.id)} />
        </View>
      ) : null}
    </View>
  );
}

export default function Explore() {
  const top = useTopPad();
  const [cat, setCat] = React.useState<Category>("trending");
  const [pulling, setPulling] = React.useState(false);
  const trending = useEvents("trending");
  const list = useEvents(cat);
  const crew = useEvents("crew");
  const rounds = useRounds();

  const total = trending.data?.pages[0]?.total;
  const rows = React.useMemo(() => list.data?.pages.flatMap((p) => p.items) ?? [], [list.data]);
  const crewCards = React.useMemo(() => (cat === "crew" ? [] : (crew.data?.pages[0]?.items ?? [])), [cat, crew.data]);

  // Quick rounds are crypto up/down rounds: they show on Trending and Crypto.
  const roundCards = React.useMemo(() => (cat === "trending" || cat === "crypto" ? (rounds.data?.items ?? []).slice(0, ROUNDS_SHOWN) : []), [cat, rounds.data]);

  const items = React.useMemo<Item[]>(() => {
    const out: Item[] = rows.slice(0, ROWS_BEFORE_CREW).map((e) => ({ t: "row", e }));
    if (rows.length > 0 && crewCards.length > 0) {
      out.push({ t: "crewHead" });
      crewCards.forEach((e, i) => out.push({ t: "crew", e, first: i === 0 }));
    }
    if (rows.length > 0 && roundCards.length > 0) {
      out.push({ t: "roundsHead" });
      roundCards.forEach((e, i) => out.push({ t: "round", e, first: i === 0 }));
    }
    const sections = crewCards.length > 0 || roundCards.length > 0;
    rows.slice(ROWS_BEFORE_CREW).forEach((e, i) => out.push({ t: "row", e, gapTop: i === 0 && sections }));
    return out;
  }, [rows, crewCards, roundCards]);

  const refresh = async () => {
    setPulling(true);
    try {
      await Promise.all([list.refetch(), crew.refetch(), rounds.refetch()]);
    } finally {
      setPulling(false);
    }
  };

  return (
    <Screen>
      {/* paddingBottom keeps a clear gap above the list, so rows scrolling up never touch the category pills. */}
      <View style={{ paddingTop: top, paddingHorizontal: 20, paddingBottom: 16, gap: 14 }}>
        <Txt w="display" s={28} accessibilityRole="header">
          Explore
        </Txt>
        <Pressable accessibilityRole="search" accessibilityLabel="Search markets" onPress={() => go("/search")} style={{ height: 48, borderRadius: 16, backgroundColor: C.card, flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 14 }}>
          <Icon name="search" size={20} color={C.muted} />
          <Txt s={16} c={C.muted} style={{ flex: 1 }} numberOfLines={1}>
            {total != null ? `Search ${count(total)} markets` : "Search markets"}
          </Txt>
        </Pressable>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginHorizontal: -20, flexGrow: 0 }} contentContainerStyle={{ paddingHorizontal: 20, gap: 8 }}>
          {PILLS.map((p) => (
            <Pill key={p.key} label={p.label} selected={p.key === cat} onPress={() => setCat(p.key)} />
          ))}
        </ScrollView>
      </View>

      <FlatList
        data={items}
        keyExtractor={(it) => (it.t === "crewHead" ? "crew-head" : it.t === "roundsHead" ? "rounds-head" : `${it.t}:${it.e.id}`)}
        renderItem={({ item }) =>
          item.t === "row" ? (
            <View style={item.gapTop ? { marginTop: 12 } : undefined}>
              <EventRow event={item.e} showDelta />
            </View>
          ) : item.t === "crewHead" ? (
            <Txt s={16} w="semi" style={{ paddingTop: 16, paddingBottom: 6 }}>
              From your crew
            </Txt>
          ) : item.t === "roundsHead" ? (
            <Txt s={16} w="semi" style={{ paddingTop: 16, paddingBottom: 6 }}>
              Quick rounds
            </Txt>
          ) : item.t === "round" ? (
            <View style={item.first ? undefined : { marginTop: 8 }}>
              <RoundCard event={item.e} compact />
            </View>
          ) : (
            <CrewCard event={item.e} first={item.first} />
          )
        }
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingTop: 4, paddingHorizontal: 20, paddingBottom: 16, gap: 4 }}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={pulling} onRefresh={() => void refresh()} tintColor={C.purpleText} colors={[C.purple]} progressBackgroundColor={C.card} />}
        onEndReachedThreshold={0.6}
        onEndReached={() => {
          if (list.hasNextPage && !list.isFetchingNextPage) void list.fetchNextPage();
        }}
        ListEmptyComponent={
          list.isPending ? (
            <View>
              {[0, 1, 2, 3, 4, 5].map((i) => (
                <SkeletonRow key={i} />
              ))}
            </View>
          ) : list.isError ? (
            <Retry line="Couldn't load markets." onRetry={() => void list.refetch()} />
          ) : cat === "crew" ? (
            <EmptyCard title="Quiet in here" body="No crew markets yet." action="Open a market" onAction={() => go("/create")} />
          ) : (
            <EmptyCard title="Quiet in here" body="No markets here yet." />
          )
        }
        ListFooterComponent={list.isFetchingNextPage ? <SkeletonRow /> : undefined}
      />
    </Screen>
  );
}
