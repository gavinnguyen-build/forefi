/** 04 Pick sharps — design/FollowPicks.dc.html */
import React from "react";
import { Pressable, ScrollView, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import type { SharpPick } from "@forefi/shared-types";
import { api } from "@/lib/api";
import { useFollow, useSetMe, useSharps } from "@/lib/queries";
import { Avatar, Btn, Screen, SkeletonRow, Txt, goBack, useBottomPad, useTopPad } from "@/ui/kit";
import { C } from "@/ui/theme";
import { RetryLine, errText } from "@/features/money/parts";
import { Progress } from "@/features/start/Progress";

function SharpRow({ sharp, following, last, onToggle }: { sharp: SharpPick; following: boolean; last: boolean; onToggle: () => void }) {
  return (
    <View style={[{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 14 }, last ? null : { borderBottomWidth: 1, borderBottomColor: C.line }]}>
      <Avatar user={sharp} size={48} fs={16} />
      <View style={{ flex: 1, gap: 3 }}>
        <Txt s={16} w="semi" numberOfLines={1}>
          {sharp.handle}
        </Txt>
        <Txt s={13} c={C.muted} numberOfLines={1}>
          {sharp.blurb}
        </Txt>
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={following ? `Following ${sharp.handle}` : `Follow ${sharp.handle}`}
        accessibilityState={{ selected: following }}
        onPress={onToggle}
        hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
        style={({ pressed }) => [
          { height: 36, borderRadius: 12, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.8 : 1 },
          following ? { paddingHorizontal: 14, borderWidth: 1, borderColor: C.line2 } : { paddingHorizontal: 16, backgroundColor: C.purple },
        ]}
      >
        <Txt s={14} w="semi" c={following ? C.text2 : C.white}>
          {following ? "Following" : "Follow"}
        </Txt>
      </Pressable>
    </View>
  );
}

export default function Sharps() {
  const { from } = useLocalSearchParams<{ from?: string }>();
  const fromFeed = from === "feed";
  const sharps = useSharps();
  const follow = useFollow();
  const setMe = useSetMe();
  const top = useTopPad(9);
  const bottom = useBottomPad(32);

  /** What the person tapped, shown at once; the list refetch confirms it. */
  const [picked, setPicked] = React.useState<Record<string, boolean>>({});
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const toggle = (s: SharpPick) => {
    const on = !(picked[s.id] ?? s.following);
    setPicked((p) => ({ ...p, [s.id]: on }));
    follow.mutate(
      { userId: s.id, on },
      {
        onError: () =>
          setPicked((p) => {
            const { [s.id]: _undo, ...rest } = p;
            return rest;
          }),
      },
    );
  };

  const done = async () => {
    if (fromFeed) return goBack("/");
    setError(null);
    setBusy(true);
    try {
      setMe(await api.onboarded());
      router.replace("/" as never);
    } catch (e) {
      setError(errText(e, "Couldn't finish. Try again."));
    } finally {
      setBusy(false);
    }
  };

  const rows = sharps.data ?? [];

  return (
    <Screen>
      <View style={{ paddingTop: top, paddingHorizontal: 24, gap: 22 }}>
        {fromFeed ? null : <Progress step={4} />}
        <Txt w="display" s={30} accessibilityRole="header">
          Follow a few sharps
        </Txt>
      </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingTop: 12, paddingHorizontal: 24 }}>
        {sharps.isLoading ? (
          [0, 1, 2, 3, 4].map((i) => <SkeletonRow key={i} />)
        ) : sharps.isError ? (
          <RetryLine text="Couldn't load sharps." onRetry={() => void sharps.refetch()} />
        ) : rows.length === 0 ? (
          <Txt s={14} c={C.muted} center style={{ paddingVertical: 24 }}>
            No sharps to show yet.
          </Txt>
        ) : (
          rows.map((s, i) => <SharpRow key={s.id} sharp={s} following={picked[s.id] ?? s.following} last={i === rows.length - 1} onToggle={() => toggle(s)} />)
        )}
      </ScrollView>
      <View style={{ paddingTop: 12, paddingHorizontal: 24, paddingBottom: bottom, gap: 8 }}>
        {error ? (
          <Txt s={13} c={C.noText} center accessibilityLiveRegion="polite">
            {error}
          </Txt>
        ) : null}
        <Btn label={fromFeed ? "Done" : "Let's go"} loading={busy} onPress={() => void done()} />
      </View>
    </Screen>
  );
}
