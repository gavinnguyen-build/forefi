/** 13 Order in progress. Route: /order/<id> */
import React from "react";
import { Animated, Easing, Platform, ScrollView, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useQueryClient } from "@tanstack/react-query";
import type { Order } from "@forefi/shared-types";
import { C, sideText } from "@/ui/theme";
import { Btn, Fi, Header, Screen, Txt, useBottomPad } from "@/ui/kit";
import Svg, { Path } from "react-native-svg";
import { haptic } from "@/ui/trade";
import { useAuth } from "@/lib/auth";
import { K, refreshMoney, useOrder } from "@/lib/queries";
import { usd } from "@/lib/format";
import { EdgeState, YoureIn } from "@/features/trade/blocks";
import { FAILED_LINE, errBody, leaveTo, rowTitle, sideLabel, signIfNeeded } from "@/features/trade/flow";

function Spinner() {
  const v = React.useRef(new Animated.Value(0)).current;
  React.useEffect(() => {
    const loop = Animated.loop(Animated.timing(v, { toValue: 1, duration: 900, easing: Easing.linear, useNativeDriver: Platform.OS !== "web" }));
    loop.start();
    return () => loop.stop();
  }, [v]);
  return (
    <Animated.View
      style={{ width: 28, height: 28, borderRadius: 14, borderWidth: 3, borderColor: C.purple, borderTopColor: C.line2, transform: [{ rotate: v.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] }) }] }}
    />
  );
}

function Step({ label, state }: { label: string; state: Order["steps"][number]["state"] }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 14, paddingVertical: 12 }}>
      {state === "done" ? (
        <View style={{ width: 28, height: 28, borderRadius: 14, backgroundColor: C.yes, alignItems: "center", justifyContent: "center" }}>
          <Svg16Check />
        </View>
      ) : state === "active" ? (
        <Spinner />
      ) : (
        <View style={{ width: 28, height: 28, borderRadius: 14, borderWidth: 2, borderColor: C.line2 }} />
      )}
      <Txt s={16} w={state === "active" ? "semi" : "body"} c={state === "todo" ? C.muted : C.text} style={{ flex: 1 }}>
        {label}
      </Txt>
    </View>
  );
}

/** 16px check with the 3px stroke drawn on the canvas. */
function Svg16Check() {
  return (
    <Svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke={C.night} strokeWidth={3} strokeLinecap="round" strokeLinejoin="round">
      <Path d="M5 12l5 5 9-10" />
    </Svg>
  );
}

export default function OrderStatus() {
  const { id: raw } = useLocalSearchParams<{ id: string }>();
  const id = Array.isArray(raw) ? raw[0] : raw;
  const q = useOrder(id);
  const auth = useAuth();
  const qc = useQueryClient();
  const bottom = useBottomPad(30);
  const [signing, setSigning] = React.useState(false);
  const [line, setLine] = React.useState<string | null>(null);

  const order = q.data;
  const state = order?.state;
  const finished = state === "filled" || state === "partial";
  const failed = state === "failed" || state === "refunded";

  React.useEffect(() => {
    if (!finished && !failed) return;
    refreshMoney(qc);
    haptic(finished ? "success" : "error");
  }, [finished, failed, qc]);

  // A finished sell has no "You're in!" — it simply lands back in the portfolio.
  const soldOut = finished && order?.side === "sell";
  React.useEffect(() => {
    if (soldOut) leaveTo("/portfolio");
  }, [soldOut]);

  const confirm = async () => {
    if (!order || signing) return;
    setSigning(true);
    setLine(null);
    try {
      const next = await signIfNeeded(order, auth.signTransactions);
      qc.setQueryData(K.order(order.id), next);
      if (next.state === "needs_signature") setLine("That didn't go through. Try again.");
    } catch (e) {
      const b = errBody(e);
      // A region answer turns the screen into the designed edge state.
      if (b.code === "region_blocked") qc.setQueryData(K.order(order.id), { ...order, state: "failed", error: b });
      else setLine(b.message);
    } finally {
      setSigning(false);
    }
  };

  const backToFeed = <Btn label="Back to feed" kind="muted" h={54} fs={16} r={16} onPress={() => leaveTo("/")} />;
  const running = !finished && !failed;

  return (
    <Screen>
      <Header title={running ? "Placing your bet" : undefined} fallback="/portfolio" />
      <ScrollView contentContainerStyle={{ flexGrow: 1, paddingTop: 8, paddingHorizontal: 24, paddingBottom: bottom, gap: 22 }} showsVerticalScrollIndicator={false}>
        {!order ? (
          q.isError ? (
            <>
              <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12 }}>
                <Fi w={150} />
                <Txt s={15} c={C.text2} center>
                  Can't load this bet right now.
                </Txt>
              </View>
              <Btn label="Try again" h={54} fs={16} r={16} onPress={() => void q.refetch()} />
              {backToFeed}
            </>
          ) : (
            <>
              <View style={{ alignItems: "center", gap: 12, paddingTop: 18, paddingBottom: 4 }}>
                <Fi w={150} />
                <View style={{ width: 180, height: 14, borderRadius: 7, backgroundColor: C.cardHi }} />
                <View style={{ width: 140, height: 30, borderRadius: 10, backgroundColor: C.line }} />
              </View>
              <View style={{ flex: 1 }} />
              {backToFeed}
            </>
          )
        ) : finished ? (
          soldOut ? null : (
            <View style={{ flex: 1, justifyContent: "center" }}>
              <YoureIn sharesFilled={order.sharesFilled} outcome={order.outcome} onShare={() => router.replace(`/share?orderId=${order.id}` as never)} onDone={() => leaveTo("/")} />
            </View>
          )
        ) : failed && order.error?.code === "region_blocked" ? (
          // 35 Edge states → "Not open in your region".
          <>
            <View style={{ flex: 1, justifyContent: "center" }}>
              <EdgeState error={order.error} onAddMoney={() => leaveTo("/")} onCancel={() => leaveTo("/")} onStillIn={() => leaveTo("/")} onSimilar={() => leaveTo("/explore")} />
            </View>
            {backToFeed}
          </>
        ) : failed ? (
          <>
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12 }}>
              <Fi w={150} />
              <Txt s={15} c={C.text2} center lh={1.4}>
                {FAILED_LINE}
              </Txt>
            </View>
            {backToFeed}
          </>
        ) : (
          <>
            <View style={{ alignItems: "center", gap: 12, paddingTop: 18, paddingBottom: 4 }}>
              <Fi w={150} />
              <Txt s={16} w="semi" center>
                {rowTitle(order)}
              </Txt>
              <Txt w="display" s={34} center>
                <Txt w="display" s={34} c={sideText(order.outcome)}>
                  {sideLabel(order.outcome)}
                </Txt>{" "}
                · {usd(order.usd, { trimZero: true })}
              </Txt>
            </View>
            <View>
              {order.steps.map((s, i) => (
                <Step key={i} label={s.label} state={s.state} />
              ))}
            </View>
            <View style={{ flex: 1 }} />
            {line ? (
              <Txt s={14} c={C.noText} center>
                {line}
              </Txt>
            ) : (
              <Txt s={14} c={C.muted} center>
                About 10 seconds. We'll ping you.
              </Txt>
            )}
            {state === "needs_signature" ? <Btn label="Confirm on this phone" h={54} fs={16} r={16} loading={signing} onPress={() => void confirm()} /> : null}
            {backToFeed}
          </>
        )}
      </ScrollView>
    </Screen>
  );
}
