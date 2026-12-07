/** 06 Feed (+ 05 Feed · empty & loading). */
import React from "react";
import { FlatList, Pressable, RefreshControl, View } from "react-native";
import type { FeedItem, FeedTab, UserLite } from "@forefi/shared-types";
import { C } from "@/ui/theme";
import { Avatar, AvatarStack, Btn, DemoTag, EmptyCard, Fi, Logo, RoundBtn, Screen, SkeletonCard, Tabs, Tag, Txt, useTopPad } from "@/ui/kit";
import { Icon } from "@/ui/icons";
import { Cover, MarketIcon, Sparkline, TintSide } from "@/ui/market";
import { sideText } from "@/ui/theme";
import { useBalance, useFeed, useMe } from "@/lib/queries";
import { ago, cents, delta, usd } from "@/lib/format";
import { Retry, YN, go, toChat, toEvent, toTrade, toUser, upColor } from "@/features/discover/shared";
import { RoundCard } from "@/features/discover/RoundCard";

const TABS: { key: FeedTab; label: string }[] = [
  { key: "following", label: "Following" },
  { key: "foryou", label: "For you" },
  { key: "live", label: "Live" },
];

type TradeItem = Extract<FeedItem, { kind: "trade" }>;
type CreatedItem = Extract<FeedItem, { kind: "market_created" }>;
type HotItem = Extract<FeedItem, { kind: "hot" }>;

/** Avatar + "maya bought YES $50 at 62¢" + time. Tapping goes to the profile. */
function Who({ user, at, children, right }: { user: UserLite; at: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={`${user.handle}, profile`} onPress={() => toUser(user.id)} style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 10 }}>
        <Avatar user={user} size={40} fs={16} />
        <View style={{ flex: 1, gap: 2 }}>
          <Txt s={14}>{children}</Txt>
          <Txt s={12} c={C.muted}>
            {ago(at)}
          </Txt>
        </View>
      </Pressable>
      {right}
    </View>
  );
}

function TradeCard({ item }: { item: TradeItem }) {
  const { user, event, market } = item;
  const d = delta(market.change24h);
  const title = event.isMulti ? `${event.title} · ${market.title}` : event.title;
  return (
    <View style={{ backgroundColor: C.card, borderRadius: 22, padding: 16, gap: 12 }}>
      <Who user={user} at={item.at}>
        <Txt s={14} w="semi">
          {user.handle}
        </Txt>
        <Txt s={14} c={C.muted}>
          {item.side === "buy" ? " bought " : " sold "}
        </Txt>
        <Txt s={14} w="semi" c={sideText(item.outcome)}>
          {YN(item.outcome)} {usd(item.usd, { trimZero: true })}
        </Txt>
        <Txt s={14} c={C.muted}>
          {" "}
          at {cents(item.price)}
        </Txt>
      </Who>
      <Pressable accessibilityRole="button" accessibilityLabel={`${title}, ${market.chance}%`} onPress={() => toEvent(event.id)} style={({ pressed }) => ({ backgroundColor: C.night, borderRadius: 16, padding: 14, gap: 10, opacity: pressed ? 0.8 : 1 })}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <MarketIcon imageUrl={event.imageUrl} category={event.category} size={40} title={event.title} />
          <Txt s={15} w="semi" lh={1.35} style={{ flex: 1 }}>
            {title}
          </Txt>
          {event.demo ? <DemoTag /> : null}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <Txt w="display" s={26}>
            {market.chance}%
          </Txt>
          {d.zero ? null : (
            <Txt s={13} w="semi" c={upColor(d.up)}>
              {d.text}
            </Txt>
          )}
          <View style={{ flex: 1 }} />
          <Sparkline values={event.sparkline ?? []} color={upColor(d.up)} />
        </View>
      </Pressable>
      <View style={{ flexDirection: "row", gap: 8 }}>
        {item.side === "buy" && market.status === "open" ? <Btn label={`Copy ${YN(item.outcome)}`} h={44} onPress={() => toTrade(market.id, item.outcome, user.id, event.id)} style={{ flex: 1 }} /> : <View style={{ flex: 1 }} />}
        <Pressable accessibilityRole="button" accessibilityLabel={`Comments, ${item.comments}`} onPress={() => toChat(event.id)} style={({ pressed }) => ({ height: 44, paddingHorizontal: 14, borderRadius: 14, backgroundColor: C.cardHi, flexDirection: "row", alignItems: "center", gap: 6, opacity: pressed ? 0.8 : 1 })}>
          <Icon name="comment" size={18} />
          <Txt s={14}>{item.comments}</Txt>
        </Pressable>
      </View>
    </View>
  );
}

function CreatedCard({ item }: { item: CreatedItem }) {
  const { user, event, market } = item;
  const f = event.friendsIn;
  return (
    <View style={{ backgroundColor: C.card, borderRadius: 22, padding: 16, gap: 12 }}>
      <Who user={user} at={item.at} right={event.crew ? <Tag label="CREW" tone="purple" /> : event.demo ? <DemoTag /> : null}>
        <Txt s={14} w="semi">
          {user.handle}
        </Txt>
        <Txt s={14} c={C.muted}>
          {" "}
          opened a market
        </Txt>
      </Who>
      <Pressable accessibilityRole="button" accessibilityLabel={event.title} onPress={() => toEvent(event.id)} style={{ gap: 12 }}>
        <Cover imageUrl={event.imageUrl} h={124} seed={event.id} category={event.category} title={event.title} />
        <Txt s={17} w="semi" lh={1.35}>
          {event.title}
        </Txt>
      </Pressable>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <TintSide outcome="yes" price={market.yesPrice} onPress={() => toTrade(market.id, "yes", undefined, event.id)} />
        <TintSide outcome="no" price={market.noPrice} onPress={() => toTrade(market.id, "no", undefined, event.id)} />
      </View>
      {f && f.count > 0 ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <AvatarStack users={f.avatars} size={20} ring={C.card} />
          <Txt s={12} c={C.muted}>
            {f.count} {f.count === 1 ? "friend" : "friends"} in
          </Txt>
        </View>
      ) : null}
    </View>
  );
}

function HotCard({ item }: { item: HotItem }) {
  const d = delta(item.market.change24h);
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`${item.event.title} ${d.text}`} onPress={() => toEvent(item.event.id)} style={({ pressed }) => ({ backgroundColor: C.card, borderRadius: 22, paddingVertical: 14, paddingHorizontal: 16, flexDirection: "row", alignItems: "center", gap: 12, opacity: pressed ? 0.8 : 1 })}>
      <Fi w={53} />
      <Txt s={13} lh={1.4} style={{ flex: 1 }}>
        <Txt s={13} w="semi">
          {item.event.title}
        </Txt>{" "}
        <Txt s={13} w="semi" c={upColor(d.up)}>
          {d.text}
        </Txt>
      </Txt>
    </Pressable>
  );
}

function Card({ item }: { item: FeedItem }) {
  if (item.kind === "trade") return <TradeCard item={item} />;
  if (item.kind === "market_created") return <CreatedCard item={item} />;
  if (item.kind === "round") return <RoundCard event={item.event} />;
  return <HotCard item={item} />;
}

export default function Feed() {
  const top = useTopPad();
  const [tab, setTab] = React.useState<FeedTab>("following");
  const [pulling, setPulling] = React.useState(false);
  const me = useMe();
  const bal = useBalance();
  const feed = useFeed(tab);
  const items = React.useMemo(() => feed.data?.pages.flatMap((p) => p.items) ?? [], [feed.data]);

  const empty = bal.data ? BigInt(bal.data.available) === 0n : false;
  const unread = (me.data?.unreadNotifications ?? 0) > 0;

  const refresh = async () => {
    setPulling(true);
    try {
      await Promise.all([feed.refetch(), bal.refetch(), me.refetch()]);
    } finally {
      setPulling(false);
    }
  };

  return (
    <Screen>
      <View style={{ paddingTop: top, paddingHorizontal: 20, paddingBottom: 12, flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <Logo h={32} />
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Balance ${bal.data ? usd(bal.data.available) : ""}. Add money`}
            hitSlop={{ top: 4, bottom: 4 }}
            onPress={() => go(empty ? "/deposit" : "/wallet")}
            style={({ pressed }) => ({ height: 36, paddingHorizontal: 14, borderRadius: 18, backgroundColor: C.card, flexDirection: "row", alignItems: "center", gap: 6, opacity: pressed ? 0.7 : 1 })}
          >
            <Txt s={14} w="semi">
              {bal.data ? usd(bal.data.available) : "$"}
            </Txt>
            <Txt s={18} w="semi" c={C.purpleText} style={{ lineHeight: 18 }}>
              +
            </Txt>
          </Pressable>
          <RoundBtn icon="bell" label={unread ? "Notifications, new" : "Notifications"} onPress={() => go("/notifications")}>
            {unread ? <View style={{ position: "absolute", top: 10, right: 11, width: 8, height: 8, borderRadius: 4, backgroundColor: C.no }} /> : null}
          </RoundBtn>
        </View>
      </View>

      <View style={{ paddingHorizontal: 20, paddingBottom: 12 }}>
        <Tabs items={TABS} value={tab} onChange={setTab} size={16} pad={6} />
      </View>

      <FlatList
        data={items}
        keyExtractor={(it) => `${it.kind}:${it.id}`}
        renderItem={({ item }) => <Card item={item} />}
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingTop: 4, paddingHorizontal: 16, paddingBottom: 16, gap: 12 }}
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={pulling} onRefresh={() => void refresh()} tintColor={C.purpleText} colors={[C.purple]} progressBackgroundColor={C.card} />}
        onEndReachedThreshold={0.6}
        onEndReached={() => {
          if (feed.hasNextPage && !feed.isFetchingNextPage) void feed.fetchNextPage();
        }}
        ListEmptyComponent={
          feed.isPending ? (
            <View style={{ gap: 12 }}>
              <SkeletonCard />
              <SkeletonCard />
              <SkeletonCard />
            </View>
          ) : feed.isError ? (
            <Retry line="Couldn't load your feed." onRetry={() => void feed.refetch()} />
          ) : tab === "following" ? (
            <EmptyCard title="Quiet in here" body="Follow a few sharps to fill your feed." action="Find sharps" onAction={() => go("/onboarding/sharps?from=feed")} />
          ) : tab === "live" ? (
            <EmptyCard title="Quiet in here" body="Nothing live right now. Check back soon." />
          ) : (
            <EmptyCard title="Quiet in here" body="Nothing to show yet." />
          )
        }
        ListFooterComponent={feed.isFetchingNextPage ? <SkeletonCard /> : undefined}
      />
    </Screen>
  );
}
