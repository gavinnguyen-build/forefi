/** 19 My profile. */
import React from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useBalance, useMe, useUser } from "@/lib/queries";
import { count, usd, usdCompact } from "@/lib/format";
import { C } from "@/ui/theme";
import { Avatar, EmptyCard, RoundBtn, Screen, SkeletonRow, Tabs, Txt, hair, useTopPad } from "@/ui/kit";
import { Icon } from "@/ui/icons";
import { ActivityItem, CreatorEarnings, HalfBtn, MadeItem, Oops, StatTile, go, pnlColor, winRate } from "@/features/social/parts";

type Tab = "activity" | "made" | "copying";

export default function MyProfile() {
  const top = useTopPad();
  const me = useMe();
  const profile = useUser(me.data?.id);
  const balance = useBalance();
  const [tab, setTab] = React.useState<Tab>("activity");

  const p = profile.data;
  const user = p ?? me.data;
  const followers = p?.followers ?? me.data?.followers;
  const following = p?.following ?? me.data?.following;
  const copyingList = p?.copying ?? [];
  const copying = copyingList.length;
  const loading = me.isLoading || profile.isLoading;
  const failed = !loading && (me.isError || profile.isError);
  const retry = () => void (me.isError ? me.refetch() : profile.refetch());

  return (
    <Screen>
      <View style={{ paddingTop: top, paddingHorizontal: 20, gap: 16 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
          {user ? <Avatar user={user} size={72} fs={32} /> : <View style={{ width: 72, height: 72, borderRadius: 36, backgroundColor: C.cardHi }} />}
          <View style={{ flex: 1, gap: 4 }}>
            <Txt w="display" s={24} numberOfLines={1}>
              {user?.handle ?? " "}
            </Txt>
            <Txt s={13} c={C.muted}>
              {followers != null && following != null ? `${count(followers)} followers · ${count(following)} following` : " "}
            </Txt>
          </View>
          <RoundBtn icon="settings" label="Settings" onPress={() => go("/settings")} />
        </View>

        <View style={{ flexDirection: "row", gap: 8 }}>
          <StatTile value={p ? usdCompact(p.pnl30d, true) : "—"} label="30-day P&L" color={p ? pnlColor(p.pnl30d) : C.text} />
          <StatTile value={p ? winRate(p) : "—"} label="Win rate" />
          <StatTile value={p?.rank != null ? `#${count(p.rank)}` : "—"} label="Leaderboard" color={C.purpleText} purple onPress={() => go("/leaderboard")} />
        </View>

        <View style={{ flexDirection: "row", gap: 8 }}>
          <HalfBtn label={balance.data ? `Wallet · ${usd(balance.data.available, { dp: 0 })}` : "Wallet"} onPress={() => go("/wallet")} />
          <HalfBtn label="Share profile" onPress={() => (user ? go(`/share?user=${encodeURIComponent(user.id)}`) : undefined)} />
        </View>

        <Tabs<Tab>
          size={15}
          pad={10}
          border
          value={tab}
          onChange={setTab}
          items={[
            { key: "activity", label: "Activity" },
            { key: "made", label: p ? `My markets · ${p.made.length}` : "My markets" },
            { key: "copying", label: p ? `Copying · ${copying}` : "Copying" },
          ]}
        />
      </View>

      <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} contentContainerStyle={{ paddingTop: 6, paddingHorizontal: 20, paddingBottom: 24 }}>
        {loading ? (
          <>
            <SkeletonRow />
            <SkeletonRow />
            <SkeletonRow />
            <SkeletonRow />
          </>
        ) : failed || !p ? (
          <Oops line="Couldn't load your profile." onRetry={retry} />
        ) : tab === "activity" ? (
          p.activity.length ? (
            p.activity.map((row, i) => <ActivityItem key={row.id} row={row} last={i === p.activity.length - 1} />)
          ) : (
            <View style={{ paddingTop: 8 }}>
              <EmptyCard title="Nothing yet" body="Your trades show up here." action="Find a market" onAction={() => go("/explore")} />
            </View>
          )
        ) : tab === "made" ? (
          p.made.length ? (
            <>
              <View style={{ paddingTop: 8, paddingBottom: 4 }}>
                <CreatorEarnings p={p} />
              </View>
              {p.made.map((row, i) => (
                <MadeItem key={row.marketId} row={row} last={i === p.made.length - 1} />
              ))}
            </>
          ) : (
            <View style={{ paddingTop: 8 }}>
              <EmptyCard title="No markets yet" body="Ask a question. Earn on every trade." action="Open a market" onAction={() => go("/create")} />
            </View>
          )
        ) : copying > 0 ? (
          copyingList.map((u, i) => (
            <Pressable key={u.id} accessibilityRole="button" accessibilityLabel={u.handle} onPress={() => go(`/autocopy/${u.id}`)} style={[{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12 }, i === copyingList.length - 1 ? null : hair]}>
              <Avatar user={u} size={40} />
              <Txt s={14} w="semi" style={{ flex: 1 }} numberOfLines={1}>
                {u.handle}
              </Txt>
              <Icon name="chevron" size={18} color={C.muted} />
            </Pressable>
          ))
        ) : (
          <View style={{ paddingTop: 8 }}>
            <EmptyCard title="Not copying anyone" body="Copy a sharp and trade when they do." action="See the leaderboard" onAction={() => go("/leaderboard")} />
          </View>
        )}
      </ScrollView>
    </Screen>
  );
}
