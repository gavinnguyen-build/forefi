/** 26 Open a market · step 3 Money & crew. */
import React from "react";
import { Pressable, View } from "react-native";
import { usd } from "@/lib/format";
import { C } from "@/ui/theme";
import { Chip, Screen, Txt } from "@/ui/kit";
import { BigBtn, Dot, FormBody, Label, Segmented, Spacer, go } from "@/features/social/parts";
import { SEEDS, moneyValid, useDraft } from "@/features/create/draft";
import { OddsSlider, PeopleSheet, StepHeader } from "@/features/create/parts";

export default function CreateMoney() {
  const d = useDraft();
  const [tagging, setTagging] = React.useState(false);
  const valid = moneyValid(d);

  return (
    <Screen>
      <StepHeader step={3} />
      <FormBody top={18} gap={16}>
        <View style={{ backgroundColor: C.card, borderRadius: 18, padding: 16, gap: 14 }}>
          <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "baseline" }}>
            <Txt s={15} w="semi">
              Starting odds
            </Txt>
            <Txt w="display" s={20} c={C.yes}>{`${d.startingOddsPct}% YES`}</Txt>
          </View>
          <OddsSlider value={d.startingOddsPct} onChange={(v) => d.set({ startingOddsPct: v })} />
        </View>

        <View style={{ gap: 8 }}>
          <Label>Seed money · comes back as the market runs</Label>
          <View style={{ flexDirection: "row", gap: 8 }}>
            {SEEDS.map((s) => (
              <Chip key={s} label={usd(s, { dp: 0 })} h={42} fs={16} selected={d.seed === s} onPress={() => d.set({ seed: s })} />
            ))}
          </View>
        </View>

        <View style={{ backgroundColor: C.card, borderRadius: 16, paddingVertical: 14, paddingHorizontal: 16, flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
          <View style={{ gap: 2 }}>
            <Txt s={15} w="semi">
              Honesty bond
            </Txt>
            <Txt s={13} c={C.muted}>
              Back 24h after you settle it
            </Txt>
          </View>
          <Txt w="display" s={20}>
            {usd(d.bond, { dp: 0 })}
          </Txt>
        </View>

        <View style={{ gap: 8 }}>
          <Label>Who can see it</Label>
          <Segmented
            fs={14}
            value={d.visibility}
            onChange={(v) => d.set({ visibility: v })}
            items={[
              { key: "everyone", label: "Everyone" },
              { key: "crew", label: "My crew" },
              { key: "tagged", label: "Tagged only" },
            ]}
          />
        </View>

        <View style={{ gap: 8 }}>
          <Label>Challenge friends</Label>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {d.tagged.map((u) => (
              <Pressable key={u.id} accessibilityRole="button" accessibilityLabel={`Remove ${u.handle}`} hitSlop={4} onPress={() => d.toggleTag(u)} style={{ height: 36, paddingLeft: 4, paddingRight: 12, borderRadius: 18, backgroundColor: C.cardHi, flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Dot user={u} size={28} />
                <Txt s={14} w="semi">
                  {u.handle}
                </Txt>
              </Pressable>
            ))}
            <Pressable accessibilityRole="button" accessibilityLabel="Tag a friend" hitSlop={4} onPress={() => setTagging(true)} style={({ pressed }) => ({ height: 36, paddingHorizontal: 14, borderRadius: 18, borderWidth: 1, borderStyle: "dashed", borderColor: C.line2, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.7 : 1 })}>
              <Txt s={14} w="semi" c={C.text2}>
                + Tag
              </Txt>
            </Pressable>
          </View>
        </View>

        <Spacer />
        <BigBtn label="Review" disabled={!valid} onPress={() => go("/create/review")} />
      </FormBody>

      <PeopleSheet visible={tagging} picked={d.tagged} onToggle={d.toggleTag} onClose={() => setTagging(false)} />
    </Screen>
  );
}
