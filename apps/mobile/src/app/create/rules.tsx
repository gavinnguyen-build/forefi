/** 25 Open a market · step 2 Rules. */
import React from "react";
import { Pressable, View } from "react-native";
import { dayTime } from "@/lib/format";
import { C } from "@/ui/theme";
import { Screen, Txt, hair } from "@/ui/kit";
import { Area, BigBtn, Field, FormBody, Label, Spacer, go } from "@/features/social/parts";
import { localZone, rulesValid, useDraft } from "@/features/create/draft";
import { StepHeader, WhenSheet } from "@/features/create/parts";

function Radio({ on }: { on: boolean }) {
  return <View style={{ width: 18, height: 18, borderRadius: 9, borderWidth: on ? 5 : 2, borderColor: on ? C.purple : C.faint }} />;
}

function WhenRow({ label, value, onPress, last }: { label: string; value: string | null; onPress: () => void; last?: boolean }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`${label}: ${value ? dayTime(value) : "not set"}`} onPress={onPress} style={({ pressed }) => [{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingVertical: 12, minHeight: 44, opacity: pressed ? 0.7 : 1 }, last ? null : hair]}>
      <Txt s={15} w="semi">
        {label}
      </Txt>
      <Txt s={15} c={value ? C.text2 : C.faint}>
        {value ? dayTime(value) : "Pick a time"}
      </Txt>
    </Pressable>
  );
}

export default function CreateRules() {
  const d = useDraft();
  const s = d.settledBy;
  const source = s.kind === "source";
  const [picking, setPicking] = React.useState<"stops" | "result" | null>(null);
  const valid = rulesValid(d);
  const wrongOrder = !!d.tradingStops && !!d.resultBy && new Date(d.resultBy).getTime() <= new Date(d.tradingStops).getTime();

  return (
    <Screen>
      <StepHeader step={2} />
      <FormBody top={18} gap={16}>
        <View style={{ gap: 8 }}>
          <Label>YES if</Label>
          <Area value={d.yesIf} onChangeText={(t) => d.set({ yesIf: t })} maxLength={400} accessibilityLabel="YES if" placeholder="What has to happen, measured where, by when" />
          <Txt s={13} c={C.muted}>
            Otherwise NO. No data means everyone is refunded.
          </Txt>
        </View>

        <View style={{ gap: 8 }}>
          <Label>Settled by</Label>
          <Pressable accessibilityRole="radio" accessibilityLabel="A public source" accessibilityState={{ selected: source }} onPress={() => d.setSettledBy({ kind: "source" })} style={{ borderRadius: 16, backgroundColor: C.card, borderWidth: source ? 2 : 0, borderColor: C.purple, padding: 14, gap: 10 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
              <Radio on={source} />
              <Txt s={15} w="semi">
                A public source
              </Txt>
            </View>
            {source ? <Field dark value={s.url} onChangeText={(t) => d.setSettledBy({ url: t })} keyboardType="url" autoCapitalize="none" autoCorrect={false} accessibilityLabel="Source link" placeholder="Link to the source" /> : null}
          </Pressable>

          <Pressable accessibilityRole="radio" accessibilityLabel="A price feed. Crypto, stocks, FX. Settles itself" accessibilityState={{ selected: !source }} onPress={() => d.setSettledBy({ kind: "price_feed" })} style={{ borderRadius: 16, backgroundColor: C.card, borderWidth: source ? 0 : 2, borderColor: C.purple, padding: 14, gap: 10 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
              <Radio on={!source} />
              <View style={{ flex: 1, gap: 2 }}>
                <Txt s={15} w="semi">
                  A price feed
                </Txt>
                <Txt s={13} c={C.muted}>
                  Crypto, stocks, FX · settles itself
                </Txt>
              </View>
            </View>
            {!source ? (
              <>
                <Field dark value={s.symbol} onChangeText={(t) => d.setSettledBy({ symbol: t.replace(/\s/g, "") })} autoCapitalize="characters" autoCorrect={false} maxLength={16} accessibilityLabel="Symbol" placeholder="Symbol" />
                <View style={{ flexDirection: "row", gap: 8 }}>
                  {(
                    [
                      [">", "Above"],
                      ["<", "Below"],
                    ] as const
                  ).map(([op, label]) => (
                    <Pressable key={op} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected: s.op === op }} onPress={() => d.setSettledBy({ op })} style={{ height: 44, paddingHorizontal: 14, borderRadius: 12, backgroundColor: s.op === op ? C.purple : C.night, alignItems: "center", justifyContent: "center" }}>
                      <Txt s={14} w="semi" c={s.op === op ? C.white : C.muted}>
                        {label}
                      </Txt>
                    </Pressable>
                  ))}
                  <Field dark value={s.value} onChangeText={(t) => d.setSettledBy({ value: t.replace(/[^\d.]/g, "") })} keyboardType="decimal-pad" maxLength={14} accessibilityLabel="Price" placeholder="Price" style={{ flex: 1 }} />
                </View>
              </>
            ) : null}
          </Pressable>
        </View>

        <View style={{ backgroundColor: C.card, borderRadius: 16, paddingVertical: 4, paddingHorizontal: 16 }}>
          <WhenRow label="Trading stops" value={d.tradingStops} onPress={() => setPicking("stops")} />
          <WhenRow label="Result by" value={d.resultBy} onPress={() => setPicking("result")} last />
        </View>
        <Txt s={12} c={wrongOrder ? C.noText : C.muted} center>
          {wrongOrder ? "The result must come after trading stops." : `Times in ${localZone()}`}
        </Txt>

        <Spacer />
        <BigBtn label="Next" disabled={!valid} onPress={() => go("/create/money")} />
      </FormBody>

      <WhenSheet visible={picking === "stops"} title="Trading stops" value={d.tradingStops} onClose={() => setPicking(null)} onPick={(iso) => d.set({ tradingStops: iso })} />
      <WhenSheet visible={picking === "result"} title="Result by" value={d.resultBy} min={d.tradingStops} onClose={() => setPicking(null)} onPick={(iso) => d.set({ resultBy: iso })} />
    </Screen>
  );
}
