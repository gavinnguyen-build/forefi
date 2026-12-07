/** 03 Turn on 1-tap — design/Onboarding.dc.html */
import React from "react";
import { Pressable, ScrollView, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useMe, useSetMe } from "@/lib/queries";
import { Btn, Fi, Screen, Txt, goBack, useBottomPad, useTopPad } from "@/ui/kit";
import { Icon } from "@/ui/icons";
import { C } from "@/ui/theme";
import { errText } from "@/features/money/parts";
import { Progress } from "@/features/start/Progress";
import { DEFAULT_PER_BET, DEFAULT_PER_DAY, PER_BET, PER_DAY, cycleBet, cycleDay, dollarsToMicros, presetFrom } from "@/features/start/limits";
import { usd } from "@/lib/format";

function LimitRow({ label, value, onPress }: { label: string; value: string; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`${label}, ${value}`} accessibilityHint="Changes the limit" onPress={onPress} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 14, borderBottomWidth: 1, borderBottomColor: C.cardHi }}>
      <Txt s={15} w="semi">
        {label}
      </Txt>
      <Txt w="display" s={20}>
        {value}
      </Txt>
    </Pressable>
  );
}

export default function OneTap() {
  const { from } = useLocalSearchParams<{ from?: string }>();
  const returning = from === "autocopy" || from === "settings";
  const auth = useAuth();
  const me = useMe();
  const setMe = useSetMe();
  const top = useTopPad(9);
  const bottom = useBottomPad(32);

  const [limits, setLimits] = React.useState({ bet: DEFAULT_PER_BET, day: DEFAULT_PER_DAY });
  const seeded = React.useRef(false);
  React.useEffect(() => {
    if (seeded.current || !me.data) return;
    seeded.current = true;
    if (me.data.oneTap.enabled) setLimits({ bet: presetFrom(me.data.oneTap.perTrade, PER_BET, DEFAULT_PER_BET), day: presetFrom(me.data.oneTap.perDay, PER_DAY, DEFAULT_PER_DAY) });
  }, [me.data]);

  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  /** Off on the server (ONE_TAP_REAL_MONEY): shown as "Coming soon"; every trade is confirmed on this phone. */
  const unavailable = me.data ? !me.data.oneTap.available : false;

  const next = () => {
    if (returning) goBack(from === "settings" ? "/settings" : "/");
    else router.push("/onboarding/sharps" as never);
  };

  const turnOn = async () => {
    setError(null);
    setBusy(true);
    try {
      const { signerId } = await auth.grantOneTap();
      setMe(await api.grantOneTap({ signerId, perTrade: dollarsToMicros(limits.bet), perDay: dollarsToMicros(limits.day) }));
      next();
    } catch (e) {
      setError(errText(e, "Couldn't turn it on. Try again."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <ScrollView contentContainerStyle={{ flexGrow: 1, paddingTop: top, paddingHorizontal: 24, paddingBottom: bottom, gap: 22 }}>
        {returning ? null : <Progress step={3} />}
        <View style={{ alignItems: "center" }}>
          <Fi w={158} />
        </View>
        <View style={{ gap: 10 }}>
          <Txt w="display" s={32} lh={1.05} center style={{ letterSpacing: -1 }}>
            Trade in one tap
          </Txt>
          <Txt s={15} lh={1.5} c={error ? C.noText : C.muted} center accessibilityLiveRegion="polite">
            {error ?? (unavailable ? "Coming soon. For now you confirm each trade on this phone." : "Approve once. Trade anywhere.")}
          </Txt>
        </View>
        <View pointerEvents={unavailable ? "none" : "auto"} accessibilityState={{ disabled: unavailable }} style={{ backgroundColor: C.card, borderRadius: 22, paddingVertical: 6, paddingHorizontal: 18, opacity: unavailable ? 0.45 : 1 }}>
          <LimitRow label="Max per bet" value={usd(dollarsToMicros(limits.bet), { dp: 0 })} onPress={() => setLimits((l) => cycleBet(l.bet, l.day))} />
          <LimitRow label="Max per day" value={usd(dollarsToMicros(limits.day), { dp: 0 })} onPress={() => setLimits((l) => cycleDay(l.bet, l.day))} />
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 14 }}>
            <Icon name="shield" size={22} color={C.yes} />
            <Txt s={13} lh={1.45} c={C.text2} style={{ flex: 1 }}>
              Withdrawals always need Face ID.
            </Txt>
          </View>
        </View>
        <View style={{ flex: 1 }} />
        <View style={{ gap: 12 }}>
          {unavailable ? (
            <Btn label="Continue" onPress={next} />
          ) : (
            <>
              <Btn label="Turn on 1-tap trading" loading={busy} onPress={() => void turnOn()} />
              <Btn label="Not now" kind="text" h={48} r={16} fs={15} disabled={busy} onPress={next} />
            </>
          )}
        </View>
      </ScrollView>
    </Screen>
  );
}
