/** 20 Someone's profile. */
import React from "react";
import { Pressable, ScrollView, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import type { PositionRow, Profile } from "@forefi/shared-types";
import { useFollow, useMe, useUser } from "@/lib/queries";
import { cents, count, pct, shares, usd, usdCompact } from "@/lib/format";
import { C, sideText } from "@/ui/theme";
import { Avatar, Fi, Screen, SkeletonCard, Tabs, Txt, useTopPad } from "@/ui/kit";
import { MarketIcon } from "@/ui/market";
import { NavBar, type NavKey } from "@/ui/NavBar";
import { ActivityItem, HalfBtn, MadeItem, Muted, Oops, StatTile, go, pnlColor } from "@/features/social/parts";

type Tab = "positions" | "made" | "activity";
const NAV: Record<NavKey, string> = { home: "/", explore: "/explore", portfolio: "/portfolio", me: "/me" };

function PositionCard({ row }: { row: PositionRow }) {
  const title = row.isMulti ? `${row.eventTitle} · ${row.marketTitle}` : row.eventTitle;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={title} onPress={() => go(`/event/${row.eventId}`)} style={({ pressed }) => ({ backgroundColor: C.card, borderRadius: 18, padding: 14, flexDirection: "row", alignItems: "center", gap: 12, opacity: pressed ? 0.8 : 1 })}>
      <MarketIcon imageUrl={row.imageUrl} category={row.category} size={40} />
      <View style={{ flex: 1, gap: 6 }}>
        <Txt s={14} w="semi" lh={1.35} numberOfLines={2}>
          {title}
        </Txt>
        <Txt s={12} c={C.muted}>
          <Txt s={12} w="bold" c={sideText(row.outcome)}>
            {row.outcome.toUpperCase()}
          </Txt>
          {` · ${shares(row.shares)} shares · avg ${cents(row.avgPrice)}`}
        </Txt>
      </View>
      <View style={{ alignItems: "flex-end", gap: 4 }}>
        <Txt s={15} w="bold">
          {usd(row.value)}
        </Txt>
        <Txt s={12} w="semi" c={row.pnlPct < 0 ? C.noText : C.yes}>
          {pct(row.pnlPct, { sign: true, dp: 1 })}
        </Txt>
      </View>
    </Pressable>
  );
}

function CreatorEarnings({ p }: { p: Profile }) {
  return (
    <View style={{ backgroundColor: "#1F1538", borderRadius: 18, padding: 14, flexDirection: "row", alignItems: "center", gap: 12 }}>
      <Fi w={58} />
      <View style={{ flex: 1, gap: 2 }}>
        <Txt s={14} w="semi">
          Creator earnings
        </Txt>
        <Txt s={12} c={C.text2}>
          {p.made.length === 1 ? "1 market" : `${p.made.length} markets`}
        </Txt>
      </View>
      <Txt w="display" s={20} c={C.purpleText}>
        {usd(p.creatorEarnings, { dp: 0 })}
      </Txt>
    </View>
  );
}

export default function UserProfile() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const top = useTopPad();
  const me = useMe();
  const q = useUser(id);
  const follow = useFollow();
  const [tab, setTab] = React.useState<Tab>("positions");
  const p = q.data;
  // Optimistic while the follow call is in flight.
  const isFollowing = follow.isPending && follow.variables?.userId === p?.id ? follow.variables.on : !!p?.isFollowing;

  return (
    <Screen>
      <View style={{ paddingTop: top, paddingHorizontal: 20, gap: 16 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
          {p ? <Avatar user={p} size={72} fs={32} /> : <View style={{ width: 72, height: 72, borderRadius: 36, backgroundColor: C.cardHi }} />}
          <View style={{ flex: 1, gap: 4 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Txt w="display" s={24} numberOfLines={1} style={{ flexShrink: 1 }}>
                {p?.handle ?? " "}
              </Txt>
              {p && (p.sharp || p.tracked) ? (
                <View style={{ paddingVertical: 3, paddingHorizontal: 7, borderRadius: 7, backgroundColor: C.purpleTint }}>
                  <Txt s={11} w="bold" c={C.purpleText}>
                    {p.sharp ? "SHARP" : "Tracked wallet"}
                  </Txt>
                </View>
              ) : null}
            </View>
          </View>
        </View>

        <View style={{ flexDirection: "row", gap: 8 }}>
          <StatTile value={p ? usdCompact(p.pnl30d, true) : "—"} label="30-day P&L" color={p ? pnlColor(p.pnl30d) : C.text} />
          <StatTile value={p ? pct(p.winRatePct) : "—"} label="Win rate" />
          <StatTile value={p ? count(p.followers) : "—"} label="Followers" />
        </View>

        {p && !p.isMe ? (
          <View style={{ flexDirection: "row", gap: 8 }}>
            <HalfBtn label={isFollowing ? "Following" : "Follow"} onPress={() => follow.mutate({ userId: p.id, on: !isFollowing })} />
            <HalfBtn label="Auto-copy" purple onPress={() => go(`/autocopy/${encodeURIComponent(p.id)}`)} />
          </View>
        ) : null}

        <Tabs<Tab>
          size={15}
          pad={10}
          border
          value={tab}
          onChange={setTab}
          items={[
            { key: "positions", label: "Positions" },
            { key: "made", label: "Markets made" },
            { key: "activity", label: "Activity" },
          ]}
        />
      </View>

      <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} contentContainerStyle={{ paddingTop: tab === "positions" ? 14 : 6, paddingHorizontal: 20, paddingBottom: 24, gap: tab === "positions" ? 10 : 0 }}>
        {q.isLoading ? (
          <View style={{ gap: 10, paddingTop: tab === "positions" ? 0 : 8 }}>
            <SkeletonCard />
            <SkeletonCard />
          </View>
        ) : q.isError || !p ? (
          <Oops line="Couldn't load this profile." onRetry={() => void q.refetch()} />
        ) : tab === "positions" ? (
          <>
            {p.positions === null ? <Muted>{`${p.handle} keeps positions private.`}</Muted> : p.positions.length === 0 ? <Muted>No open positions.</Muted> : p.positions.map((row) => <PositionCard key={`${row.marketId}-${row.outcome}`} row={row} />)}
            {p.made.length > 0 ? <CreatorEarnings p={p} /> : null}
          </>
        ) : tab === "made" ? (
          p.made.length ? (
            p.made.map((row, i) => <MadeItem key={row.marketId} row={row} last={i === p.made.length - 1} />)
          ) : (
            <Muted>No markets yet.</Muted>
          )
        ) : p.activity.length ? (
          p.activity.map((row, i) => <ActivityItem key={row.id} row={row} last={i === p.activity.length - 1} />)
        ) : (
          <Muted>Nothing yet.</Muted>
        )}
      </ScrollView>
      {/* The canvas draws the main nav on 20 with nothing highlighted; the profile tab has no highlighted state. */}
      <NavBar active="me" me={me.data} onNavigate={(k) => router.navigate(NAV[k] as never)} />
    </Screen>
  );
}
