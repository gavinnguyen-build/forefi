/** 23 Notifications. */
import React from "react";
import { Pressable, ScrollView, View } from "react-native";
import type { Notification } from "@forefi/shared-types";
import { C, sideText } from "@/ui/theme";
import { Avatar, EmptyCard, Fi, Header, Screen, SkeletonRow, Txt, hair } from "@/ui/kit";
import { Icon, type IconName } from "@/ui/icons";
import { api } from "@/lib/api";
import { K, queryClient, useNotifications } from "@/lib/queries";
import { ago, delta, relDay, usd } from "@/lib/format";
import { Retry, YN, go, toEvent, toTrade, toUser, upColor } from "@/features/discover/shared";

/** Where the row itself goes. */
function open(n: Notification) {
  const e = () => (n.eventId ? toEvent(n.eventId) : n.user ? toUser(n.user.id) : undefined);
  switch (n.kind) {
    case "won":
    case "lost":
      return n.settlementId ? go(`/settled/${encodeURIComponent(n.settlementId)}`) : e();
    case "resolve_needed":
      return n.marketId ? go(`/resolve/${encodeURIComponent(n.marketId)}`) : e();
    case "order":
      return n.orderId ? go(`/order/${encodeURIComponent(n.orderId)}`) : e();
    default:
      return e();
  }
}

function IconDot({ bg, icon, color }: { bg: string; icon: IconName; color: string }) {
  return (
    <View style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: bg, alignItems: "center", justifyContent: "center" }}>
      <Icon name={icon} size={20} color={color} />
    </View>
  );
}

function Lead({ n }: { n: Notification }) {
  if (n.kind === "won" || n.kind === "lost") {
    return (
      <View style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: n.kind === "won" ? C.yesTint : C.cardHi, alignItems: "center", justifyContent: "center" }}>
        <Fi w={36} />
      </View>
    );
  }
  if (n.kind === "price_move") return <IconDot bg={C.cardHi} icon="trend" color={upColor(delta(n.delta).up)} />;
  if (n.kind === "resolve_needed" || n.kind === "closing" || n.kind === "dispute") return <IconDot bg={C.purpleTint} icon="clock" color={C.purpleText} />;
  if (n.user) return <Avatar user={n.user} size={44} fs={16} />;
  return <IconDot bg={C.cardHi} icon="bolt" color={C.purpleText} />;
}

function Words({ n }: { n: Notification }) {
  const B = ({ children, c }: { children: React.ReactNode; c?: string }) => (
    <Txt s={15} w="semi" c={c}>
      {children}
    </Txt>
  );
  let inner: React.ReactNode;
  if (n.kind === "follow_trade" && n.user && n.outcome) {
    inner = (
      <>
        <B>{n.user.handle}</B> bought{" "}
        <B c={sideText(n.outcome)}>
          {YN(n.outcome)}
          {n.usd ? ` ${usd(n.usd, { trimZero: true })}` : ""}
        </B>
      </>
    );
  } else if (n.kind === "copied" && n.user) {
    inner = (
      <>
        <B>{n.user.handle}</B> copied your trade
      </>
    );
  } else if (n.kind === "challenge" && n.user) {
    inner = (
      <>
        <B>{n.user.handle}</B> challenged you
      </>
    );
  } else if (n.kind === "price_move" && n.delta) {
    const d = delta(n.delta);
    inner = (
      <>
        <B>{n.title}</B> <B c={upColor(d.up)}>{d.text}</B>
      </>
    );
  } else {
    inner = (
      <>
        <B>{n.title}</B>
        {n.body ? ` ${n.body}` : ""}
      </>
    );
  }
  return (
    <Txt s={15} lh={1.4} style={{ flex: 1 }}>
      {inner}
    </Txt>
  );
}

function Row({ n, last }: { n: Notification; last: boolean }) {
  const copy = (n.action === "copy" || n.kind === "follow_trade") && n.marketId && n.outcome ? { marketId: n.marketId, outcome: n.outcome } : null;
  const view = !copy && (n.action === "view" || n.kind === "challenge") && (n.eventId || n.user);
  // The Copy button sits next to the row's pressable, not inside it (a button can't hold another button on web).
  return (
    <View style={[{ flexDirection: "row", alignItems: "center", gap: 12 }, last ? null : hair]}>
      <Pressable accessibilityRole="button" onPress={() => open(n)} style={({ pressed }) => ({ flex: 1, flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12, opacity: pressed ? 0.7 : 1 })}>
        <Lead n={n} />
        <Words n={n} />
        {copy ? null : view ? (
          <View style={{ height: 34, paddingHorizontal: 14, borderRadius: 11, backgroundColor: C.cardHi, alignItems: "center", justifyContent: "center" }}>
            <Txt s={14} w="semi">
              View
            </Txt>
          </View>
        ) : (
          <Txt s={13} c={C.muted}>
            {ago(n.at)}
          </Txt>
        )}
      </Pressable>
      {copy ? (
        <Pressable accessibilityRole="button" accessibilityLabel={`Copy ${YN(copy.outcome)}`} hitSlop={{ top: 5, bottom: 5 }} onPress={() => toTrade(copy.marketId, copy.outcome, n.user?.id, n.eventId ?? undefined)} style={({ pressed }) => ({ height: 34, paddingHorizontal: 14, borderRadius: 11, backgroundColor: C.purple, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.8 : 1 })}>
          <Txt s={14} w="semi" c={C.white}>
            Copy
          </Txt>
        </Pressable>
      ) : null}
    </View>
  );
}

export default function Notifications() {
  const q = useNotifications();

  // Opening the screen marks everything read (the bell dot on the feed clears).
  React.useEffect(() => {
    api
      .readNotifications()
      .then(() => {
        void queryClient.invalidateQueries({ queryKey: K.me });
        void queryClient.invalidateQueries({ queryKey: K.notifications });
      })
      .catch(() => {});
  }, []);

  const all = q.data ?? [];
  const today = all.filter((n) => relDay(n.at) === "Today");
  const earlier = all.filter((n) => relDay(n.at) !== "Today");

  return (
    <Screen>
      <Header title="Notifications" />
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingTop: 8, paddingHorizontal: 20, paddingBottom: 24 }} showsVerticalScrollIndicator={false}>
        {q.isPending ? (
          [0, 1, 2, 3, 4].map((i) => <SkeletonRow key={i} />)
        ) : q.isError ? (
          <Retry line="Couldn't load notifications." onRetry={() => void q.refetch()} />
        ) : all.length === 0 ? (
          <EmptyCard title="Quiet in here" body="Nothing new yet." />
        ) : (
          <>
            {today.length > 0 ? (
              <Txt s={13} w="semi" c={C.muted} style={{ paddingVertical: 8 }}>
                Today
              </Txt>
            ) : null}
            {today.map((n, i) => (
              <Row key={n.id} n={n} last={i === today.length - 1 && earlier.length === 0} />
            ))}
            {earlier.length > 0 ? (
              <Txt s={13} w="semi" c={C.muted} style={{ paddingTop: today.length > 0 ? 16 : 8, paddingBottom: 8 }}>
                Earlier
              </Txt>
            ) : null}
            {earlier.map((n, i) => (
              <Row key={n.id} n={n} last={i === earlier.length - 1} />
            ))}
          </>
        )}
      </ScrollView>
    </Screen>
  );
}
