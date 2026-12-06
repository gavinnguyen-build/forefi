/** 28 Resolve — the creator picks the answer. */
import React from "react";
import { Image, Pressable, View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import * as ImagePicker from "expo-image-picker";
import { useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "@/lib/api";
import { K } from "@/lib/queries";
import { day, usdCompact } from "@/lib/format";
import { C, F } from "@/ui/theme";
import { Header, Screen, SkeletonCard, Txt, goBack } from "@/ui/kit";
import { Icon } from "@/ui/icons";
import { haptic } from "@/ui/trade";
import { BigBtn, DashedBtn, Field, FormBody, Label, Oops, Spacer, useCrewMarket } from "@/features/social/parts";
import { cleanUrl } from "@/features/create/draft";

type Pick = "yes" | "no";
const PICKED: Record<Pick, { border: string; bg: string; fg: string }> = {
  yes: { border: C.yes, bg: C.yesTint, fg: C.yes },
  no: { border: C.no, bg: C.noTint, fg: C.noText },
};

export default function Resolve() {
  const { marketId, eventId: eventIdParam } = useLocalSearchParams<{ marketId: string; eventId?: string }>();
  const qc = useQueryClient();
  const m = useCrewMarket(marketId, eventIdParam);
  const [pick, setPick] = React.useState<Pick | null>(null);
  const [proof, setProof] = React.useState("");
  const [photo, setPhoto] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const ended = m.crew?.tradingStops ?? m.made?.closeTime ?? m.event?.closeTime;
  const meta = [ended ? `Ended ${day(ended)}` : null, m.made ? `${usdCompact(m.made.traded)} traded` : null].filter(Boolean).join(" · ");
  const valid = !!pick && proof.trim().length > 3;

  const addPhoto = async () => {
    const res = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], quality: 0.8 });
    if (!res.canceled && res.assets[0]) setPhoto(res.assets[0].uri);
  };

  const submit = async () => {
    if (!pick || !marketId) return;
    setBusy(true);
    setError(null);
    try {
      await api.crewResolve(marketId, pick, cleanUrl(proof));
      haptic("success");
      if (m.eventId) await qc.invalidateQueries({ queryKey: K.event(m.eventId) });
      void qc.invalidateQueries({ queryKey: K.notifications });
      void qc.invalidateQueries({ queryKey: ["user"] });
      goBack(m.eventId ? `/event/${m.eventId}` : "/");
    } catch (e) {
      haptic("error");
      setError(e instanceof ApiError ? e.message : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <Header title="Pick the answer" />
      <FormBody>
        {m.loading ? (
          <SkeletonCard />
        ) : m.missing ? (
          <Oops line="Open this from the market page." />
        ) : !m.title ? (
          <Oops line="Couldn't load this market." onRetry={() => void m.refetch()} />
        ) : (
          <>
            <View style={{ backgroundColor: C.card, borderRadius: 18, padding: 16, gap: 6 }}>
              {meta ? (
                <Txt s={13} c={C.muted}>
                  {meta}
                </Txt>
              ) : null}
              <Txt s={17} w="semi" lh={1.35}>
                {m.title}
              </Txt>
            </View>

            <View style={{ flexDirection: "row", gap: 10 }}>
              {(["yes", "no"] as const).map((o) => {
                const on = pick === o;
                return (
                  <Pressable key={o} accessibilityRole="radio" accessibilityLabel={o.toUpperCase()} accessibilityState={{ selected: on }} onPress={() => (haptic(), setPick(o))} style={{ flex: 1, height: 84, borderWidth: 2, borderColor: on ? PICKED[o].border : C.card, borderRadius: 18, backgroundColor: on ? PICKED[o].bg : C.card, alignItems: "center", justifyContent: "center" }}>
                    <Txt s={26} c={on ? PICKED[o].fg : C.text2} style={{ fontFamily: F.display }}>
                      {o.toUpperCase()}
                    </Txt>
                  </Pressable>
                );
              })}
            </View>

            <View style={{ gap: 8 }}>
              <Label>Proof</Label>
              <Field value={proof} onChangeText={setProof} keyboardType="url" autoCapitalize="none" autoCorrect={false} accessibilityLabel="Proof link" placeholder="Link that shows the result" />
              {photo ? (
                <Pressable accessibilityRole="button" accessibilityLabel="Remove photo" onPress={() => setPhoto(null)} style={{ height: 44, borderRadius: 14, borderWidth: 1, borderStyle: "dashed", borderColor: C.line2, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 10 }}>
                  <Image source={{ uri: photo }} style={{ width: 28, height: 28, borderRadius: 8 }} />
                  <Txt s={14} w="semi" c={C.text2}>
                    Photo added · tap to remove
                  </Txt>
                </Pressable>
              ) : (
                <DashedBtn label="+ Add a photo" onPress={() => void addPhoto()} />
              )}
            </View>

            <View style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12, paddingHorizontal: 14, borderRadius: 14, backgroundColor: C.purpleTint }}>
              <Icon name="clock" size={22} color={C.purpleText} />
              <Txt s={14} lh={1.4} c={C.text2} style={{ flex: 1 }}>
                24h for anyone to dispute. Bond back after.
              </Txt>
            </View>

            {error ? (
              <Txt s={14} c={C.noText} center>
                {error}
              </Txt>
            ) : null}
            <Spacer />
            <BigBtn label={pick ? `Submit ${pick.toUpperCase()}` : "Submit"} disabled={!valid} loading={busy} onPress={() => void submit()} />
          </>
        )}
      </FormBody>
    </Screen>
  );
}
