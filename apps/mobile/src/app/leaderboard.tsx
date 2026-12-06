/** 22 Leaderboard. */
import React from "react";
import { Image, Pressable, ScrollView, View } from "react-native";
import type { LeaderRow, Leaderboard } from "@forefi/shared-types";
import { useLeaderboard } from "@/lib/queries";
import { count, usdCompact } from "@/lib/format";
import { C } from "@/ui/theme";
import { Avatar, Header, Screen, SkeletonRow, Txt, hair, useBottomPad } from "@/ui/kit";
import { Dot, Muted, Oops, Segmented, go, pnlColor } from "@/features/social/parts";

type Period = Leaderboard["period"];
const PERIODS: { key: Period; label: string }[] = [
  { key: "day", label: "Today" },
  { key: "week", label: "Week" },
  { key: "season", label: "Season" },
];

const open = (r: LeaderRow) => go(r.isMe ? "/me" : `/user/${encodeURIComponent(r.user.id)}`);
const initial = (h: string) => (h.replace(/^whale\s+/i, "").charAt(0) || "?").toUpperCase();

/** Podium column: 2nd and 3rd are 96 wide with a 56 avatar; 1st is 104 wide, 68 avatar with a purple ring. */
function Step({ row }: { row: LeaderRow }) {
  const first = row.rank === 1;
  const size = first ? 68 : 56;
  const face = (
    <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: row.user.avatarColor, alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
      {row.user.avatarUrl ? (
        <Image source={{ uri: row.user.avatarUrl }} style={{ width: size, height: size }} />
      ) : (
        <Txt s={first ? 24 : 20} w="bold" c={C.night}>
          {initial(row.user.handle)}
        </Txt>
      )}
    </View>
  );
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`Number ${row.rank}, ${row.user.handle}, ${usdCompact(row.pnl, true)}`} onPress={() => open(row)} style={({ pressed }) => ({ width: first ? 104 : 96, alignItems: "center", gap: 6, opacity: pressed ? 0.8 : 1 })}>
      {/* outline 3px + offset 3px: drawn outside the avatar without taking space */}
      {first ? <View style={{ margin: -6, padding: 3, borderWidth: 3, borderColor: C.purple, borderRadius: 40 }}>{face}</View> : face}
      <Txt s={first ? 15 : 14} w="semi" numberOfLines={1}>
        {row.user.handle}
      </Txt>
      <View style={{ alignSelf: "stretch", height: first ? 96 : row.rank === 2 ? 70 : 56, borderTopLeftRadius: 14, borderTopRightRadius: 14, backgroundColor: first ? C.purpleTint : C.card, alignItems: "center", justifyContent: "center", gap: 2 }}>
        <Txt w="display" s={first ? 26 : 20}>
          {row.rank}
        </Txt>
        <Txt s={first ? 13 : 12} w="semi" c={pnlColor(row.pnl)}>
          {usdCompact(row.pnl, true)}
        </Txt>
      </View>
    </Pressable>
  );
}

export default function LeaderboardScreen() {
  const [period, setPeriod] = React.useState<Period>("week");
  const q = useLeaderboard(period);
  const bottom = useBottomPad(30);
  const top = q.data?.top ?? [];
  const byRank = (n: number) => top.find((r) => r.rank === n);
  const podium = [byRank(2), byRank(1), byRank(3)].filter((r): r is LeaderRow => !!r);
  const rest = top.filter((r) => r.rank > 3);
  const me = q.data?.me;

  return (
    <Screen>
      <Header title="Leaderboard" />
      <View style={{ paddingTop: 8, paddingHorizontal: 20, gap: 18 }}>
        <Segmented items={PERIODS} value={period} onChange={setPeriod} h={36} fs={14} />
        {podium.length ? (
          <View style={{ flexDirection: "row", alignItems: "flex-end", justifyContent: "center", gap: 12, paddingTop: 8 }}>
            {podium.map((r) => (
              <Step key={r.user.id} row={r} />
            ))}
          </View>
        ) : null}
      </View>

      <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} contentContainerStyle={{ paddingTop: 8, paddingHorizontal: 20, paddingBottom: 12 }}>
        {q.isLoading ? (
          <>
            <SkeletonRow />
            <SkeletonRow />
            <SkeletonRow />
            <SkeletonRow />
          </>
        ) : q.isError ? (
          <Oops line="Couldn't load the leaderboard." onRetry={() => void q.refetch()} />
        ) : top.length === 0 ? (
          <Muted>Nobody on the board yet.</Muted>
        ) : (
          rest.map((r, i) => (
            <Pressable key={r.user.id} accessibilityRole="button" accessibilityLabel={`Number ${r.rank}, ${r.user.handle}, ${usdCompact(r.pnl, true)}`} onPress={() => open(r)} style={({ pressed }) => [{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12, opacity: pressed ? 0.7 : 1 }, i < rest.length - 1 ? hair : null]}>
              <Txt s={16} w="semi" c={C.muted} style={{ minWidth: 24 }}>
                {r.rank}
              </Txt>
              <Dot user={r.user} size={36} />
              <Txt s={16} w="semi" style={{ flex: 1 }} numberOfLines={1}>
                {r.user.handle}
              </Txt>
              <Txt s={16} w="semi" c={pnlColor(r.pnl)}>
                {usdCompact(r.pnl, true)}
              </Txt>
            </Pressable>
          ))
        )}
      </ScrollView>

      {me ? (
        <Pressable accessibilityRole="button" accessibilityLabel={`You, number ${me.rank}, ${usdCompact(me.pnl, true)}`} onPress={() => go("/me")} style={({ pressed }) => ({ marginHorizontal: 16, marginBottom: bottom, paddingVertical: 14, paddingHorizontal: 16, borderRadius: 18, backgroundColor: C.purpleTint, flexDirection: "row", alignItems: "center", gap: 12, opacity: pressed ? 0.85 : 1 })}>
          <Txt s={16} w="bold" c={C.purpleText}>{`#${count(me.rank)}`}</Txt>
          <Avatar user={me.user} size={36} fs={16} />
          <Txt s={16} w="semi" style={{ flex: 1 }}>
            You
          </Txt>
          <Txt s={16} w="semi" c={pnlColor(me.pnl)}>
            {usdCompact(me.pnl, true)}
          </Txt>
        </Pressable>
      ) : (
        <View style={{ height: bottom }} />
      )}
    </Screen>
  );
}
