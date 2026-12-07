/** 25 Open a market · step 2: the question (suggested from the data, the creator may reword it) and the fixed rule.
 *  The rule, answers and times come from the API (`DataPreview`) and can't be edited (docs/DECISIONS.md D6). */
import React from "react";
import { Image, Pressable, TextInput, View } from "react-native";
import * as ImagePicker from "expo-image-picker";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { dayTime } from "@/lib/format";
import { C, F } from "@/ui/theme";
import { Screen, Txt, hair } from "@/ui/kit";
import { Icon } from "@/ui/icons";
import { BigBtn, FormBody, Label, Spacer, go } from "@/features/social/parts";
import { localZone, questionValid, toReq, useDraft } from "@/features/create/draft";
import { StepHeader } from "@/features/create/parts";

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = React.useState(value);
  React.useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

function TimeRow({ label, value, last }: { label: string; value: string; last?: boolean }) {
  return (
    <View style={[{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingVertical: 12, minHeight: 44 }, last ? null : hair]}>
      <Txt s={15} w="semi">
        {label}
      </Txt>
      <Txt s={15} c={C.text2}>
        {dayTime(value)}
      </Txt>
    </View>
  );
}

export default function CreateQuestion() {
  const d = useDraft();
  const p = d.preview;
  const valid = questionValid(d);
  const labels = p && p.answers !== "yes_no" ? p.answers : null;

  // There is no upload endpoint: the picked photo is a local preview only and is never sent (coverUrl stays null).
  const pickCover = async () => {
    const res = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], quality: 0.8 });
    if (!res.canceled && res.assets[0]) d.set({ coverUrl: res.assets[0].uri });
  };

  // "Similar market exists": checked on the full request (the server re-derives the rule from the data).
  const question = useDebounced(d.question.trim(), 600);
  const probe = question.length >= 10 && p ? toReq({ ...d, question }) : null;
  const check = useQuery({ queryKey: ["crew-check", "similar", question, d.previewFor], queryFn: () => api.crewCheck(probe!), enabled: !!probe, staleTime: 60_000, retry: false });
  const similar = probe ? check.data?.similar : null;

  if (!p)
    return (
      <Screen>
        <StepHeader step={2} />
        <FormBody top={18}>
          <Txt s={15} c={C.text2}>
            Pick the data first.
          </Txt>
          <Spacer />
          <BigBtn label="Back" onPress={() => go("/create")} />
        </FormBody>
      </Screen>
    );

  return (
    <Screen>
      <StepHeader step={2} />
      <FormBody top={18} gap={16}>
        <View style={{ gap: 8 }}>
          <Label>Your question</Label>
          <TextInput
            value={d.question}
            onChangeText={(t) => d.set({ question: t })}
            multiline
            maxLength={140}
            textAlignVertical="top"
            accessibilityLabel="Your question"
            placeholder="Ask a yes-or-no question"
            placeholderTextColor={C.faint}
            selectionColor={C.purple}
            style={{ borderWidth: 2, borderColor: C.purple, borderRadius: 16, backgroundColor: C.card, color: C.text, padding: 14, paddingTop: 14, fontFamily: F.semi, fontSize: 17, lineHeight: 23, minHeight: 78 }}
          />
        </View>

        <Pressable accessibilityRole="button" accessibilityLabel="Add a cover photo" onPress={() => void pickCover()} style={({ pressed }) => ({ height: 64, borderWidth: 1, borderStyle: "dashed", borderColor: C.line2, borderRadius: 16, flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 12, opacity: pressed ? 0.7 : 1 })}>
          <View style={{ width: 44, height: 44, borderRadius: 12, backgroundColor: C.cardHi, alignItems: "center", justifyContent: "center", overflow: "hidden" }}>{d.coverUrl ? <Image source={{ uri: d.coverUrl }} style={{ width: 44, height: 44 }} /> : <Icon name="photo" size={22} color={C.purpleText} />}</View>
          <Txt s={14} w="semi" c={C.text2}>
            Add a cover photo
          </Txt>
        </Pressable>

        {labels ? (
          <View style={{ gap: 8 }}>
            <Label>Answers</Label>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {labels.map((l) => (
                <View key={l} style={{ height: 40, paddingHorizontal: 14, borderRadius: 12, backgroundColor: C.cardHi, alignItems: "center", justifyContent: "center" }}>
                  <Txt s={14} w="bold" c={C.text2}>
                    {l}
                  </Txt>
                </View>
              ))}
            </View>
          </View>
        ) : null}

        <View style={{ gap: 8 }}>
          <Label>{labels ? "Rules" : "YES if"}</Label>
          <View accessibilityLabel={`Rules: ${p.yesIf}`} style={{ borderRadius: 16, backgroundColor: C.card, padding: 14 }}>
            <Txt s={15} c={C.text2} lh={1.4}>
              {p.yesIf}
            </Txt>
          </View>
          <Txt s={13} c={C.muted}>{`Settled by ${p.label}. The rule is fixed; you can reword the question.`}</Txt>
        </View>

        <View style={{ backgroundColor: C.card, borderRadius: 16, paddingVertical: 4, paddingHorizontal: 16 }}>
          <TimeRow label="Trading stops" value={p.tradingStops} />
          <TimeRow label="Result by" value={p.resultBy} last />
        </View>
        <Txt s={12} c={C.muted} center>{`Times in ${localZone()}`}</Txt>

        {similar ? (
          <Pressable accessibilityRole="button" accessibilityLabel={`Similar market exists: ${similar.title}. Trade it`} onPress={() => go(`/event/${similar.id}`)} style={({ pressed }) => ({ backgroundColor: C.purpleTint, borderRadius: 16, paddingVertical: 12, paddingHorizontal: 14, flexDirection: "row", alignItems: "center", gap: 12, opacity: pressed ? 0.8 : 1 })}>
            <Icon name="similar" size={22} color={C.purpleText} />
            <View style={{ flex: 1, gap: 2 }}>
              <Txt s={14} w="semi">
                Similar market exists
              </Txt>
              <Txt s={13} c={C.text2} numberOfLines={1}>
                {similar.markets[0] && !similar.isMulti ? `${similar.title} · ${Math.round(similar.markets[0].chance)}%` : similar.title}
              </Txt>
            </View>
            <Txt s={14} w="semi" c={C.purpleText}>
              Trade it
            </Txt>
          </Pressable>
        ) : null}

        <Spacer />
        {d.question.trim().length > 0 && d.question.trim().length < 10 ? (
          <Txt s={13} c={C.noText} center>
            Write the question in 10–140 characters.
          </Txt>
        ) : null}
        <BigBtn label="Next" disabled={!valid} onPress={() => go("/create/money")} />
      </FormBody>
    </Screen>
  );
}
