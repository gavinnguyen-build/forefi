/** 24 Open a market · step 1 Question. */
import React from "react";
import { Image, Pressable, TextInput, View } from "react-native";
import * as ImagePicker from "expo-image-picker";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { C, F } from "@/ui/theme";
import { Pill, RoundBtn, Screen, Txt, goBack } from "@/ui/kit";
import { Icon } from "@/ui/icons";
import { BigBtn, DashedBtn, Field, FormBody, Label, Segmented, Spacer, go } from "@/features/social/parts";
import { CATEGORIES, MAX_ANSWERS, MIN_ANSWERS, questionValid, toReq, useDraft } from "@/features/create/draft";
import { StepHeader } from "@/features/create/parts";

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = React.useState(value);
  React.useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export default function CreateQuestion() {
  const d = useDraft();
  const multi = d.answers !== "yes_no";
  const labels = d.answers === "yes_no" ? [] : d.answers;
  const valid = questionValid(d);

  // There is no upload endpoint: the picked photo is a local preview only and is never sent (coverUrl stays null).
  const pickCover = async () => {
    const res = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], quality: 0.8 });
    if (!res.canceled && res.assets[0]) d.set({ coverUrl: res.assets[0].uri });
  };

  const setLabel = (i: number, text: string) => d.set({ answers: labels.map((l, j) => (j === i ? text : l)) });

  // "Similar market exists": the check runs on the draft so far (times are provisional at this step).
  const question = useDebounced(d.question.trim(), 600);
  const probe = question.length >= 8 && d.category ? toReq({ ...d, question }, true) : null;
  const check = useQuery({
    queryKey: ["crew-check", "similar", question, d.category],
    queryFn: () => api.crewCheck(probe!),
    enabled: !!probe,
    staleTime: 60_000,
    retry: false,
  });
  const similar = probe ? check.data?.similar : null;

  return (
    <Screen>
      <StepHeader step={1} close onBack={() => goBack("/")} />
      <FormBody top={18}>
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

        <View style={{ gap: 8 }}>
          <Label>Answers</Label>
          <Segmented
            value={multi ? "multi" : "yes_no"}
            onChange={(k) => d.set({ answers: k === "yes_no" ? "yes_no" : labels.length ? labels : ["", ""] })}
            items={[
              { key: "yes_no", label: "Yes / No" },
              { key: "multi", label: "Multiple choice" },
            ]}
          />
          {multi ? (
            <>
              {labels.map((l, i) => (
                <View key={i} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Field value={l} onChangeText={(t) => setLabel(i, t)} maxLength={40} placeholder={`Answer ${i + 1}`} accessibilityLabel={`Answer ${i + 1}`} style={{ flex: 1 }} />
                  {labels.length > MIN_ANSWERS ? <RoundBtn icon="close" label={`Remove answer ${i + 1}`} onPress={() => d.set({ answers: labels.filter((_, j) => j !== i) })} /> : null}
                </View>
              ))}
              {labels.length < MAX_ANSWERS ? <DashedBtn label="+ Add answer" onPress={() => d.set({ answers: [...labels, ""] })} /> : null}
            </>
          ) : null}
        </View>

        <View style={{ gap: 8 }}>
          <Label>Category</Label>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {CATEGORIES.map((c) => (
              <Pill key={c.key} label={c.label} selected={d.category === c.key} onPress={() => d.set({ category: c.key })} />
            ))}
          </View>
        </View>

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
        <BigBtn label="Next" disabled={!valid} onPress={() => go("/create/rules")} />
      </FormBody>
    </Screen>
  );
}
