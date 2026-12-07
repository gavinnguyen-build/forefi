/** Pieces of "Open a market" (24–27): step header, odds slider, time picker, people picker. */
import React from "react";
import { Modal, Pressable, ScrollView, TextInput, View } from "react-native";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import type { UserLite } from "@forefi/shared-types";
import { useSearch, useSharps } from "@/lib/queries";
import { C, F } from "@/ui/theme";
import { Avatar, Btn, RoundBtn, SkeletonRow, Txt, goBack, hair, useTopPad } from "@/ui/kit";
import { Icon } from "@/ui/icons";
import { Sheet } from "@/ui/trade";
import { localZone } from "./draft";
import { ceilTo, dayName, days, earliest, hhmm, leadLine, monthDay, presetSub, presets, startOfDay, summary, withDay, withTime } from "./when";

/** "Open a market" + "n/3" + the three 4px progress segments. */
export function StepHeader({ step, close, onBack }: { step: 1 | 2 | 3; close?: boolean; onBack?: () => void }) {
  const top = useTopPad();
  return (
    <View style={{ paddingTop: top, paddingHorizontal: 16, gap: 14 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <RoundBtn label={close ? "Close" : "Back"} onPress={onBack ?? (() => goBack("/"))}>
          <Icon name={close ? "close" : "back"} size={18} />
        </RoundBtn>
        <Txt w="display" s={24} style={{ flex: 1 }} numberOfLines={1}>
          Open a market
        </Txt>
        <Txt s={14} w="semi" c={C.muted}>
          {`${step}/3`}
        </Txt>
      </View>
      <View accessibilityLabel={`Step ${step} of 3`} style={{ flexDirection: "row", gap: 6, paddingHorizontal: 4 }}>
        {[1, 2, 3].map((i) => (
          <View key={i} style={{ flex: 1, height: 4, borderRadius: 2, backgroundColor: i <= step ? C.purple : C.line2 }} />
        ))}
      </View>
    </View>
  );
}

/** The 8px track with a green fill and a 24px knob (26 Starting odds). Drag or tap; 1–99. */
export function OddsSlider({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  const [w, setW] = React.useState(0);
  const set = React.useCallback(
    (x: number) => {
      if (w <= 0) return;
      onChange(Math.min(99, Math.max(1, Math.round((x / w) * 100))));
    },
    [w, onChange],
  );
  const pan = Gesture.Pan()
    .runOnJS(true)
    .minDistance(0)
    .hitSlop({ top: 18, bottom: 18, left: 12, right: 12 })
    .onBegin((e) => set(e.x))
    .onUpdate((e) => set(e.x));
  return (
    <GestureDetector gesture={pan}>
      <View
        onLayout={(e) => setW(e.nativeEvent.layout.width)}
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel="Starting odds"
        accessibilityValue={{ min: 1, max: 99, now: value, text: `${value}% YES` }}
        accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
        onAccessibilityAction={(e) => onChange(Math.min(99, Math.max(1, value + (e.nativeEvent.actionName === "increment" ? 1 : -1))))}
        style={{ height: 8, borderRadius: 4, backgroundColor: C.line2 }}
      >
        <View style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: `${value}%`, borderRadius: 4, backgroundColor: C.yes }} />
        <View style={{ position: "absolute", left: `${value}%`, top: -8, width: 24, height: 24, marginLeft: -12, borderRadius: 12, backgroundColor: C.text }} />
      </View>
    </GestureDetector>
  );
}

function SheetModal({ visible, onClose, children }: { visible: boolean; onClose: () => void; children: React.ReactNode }) {
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <GestureHandlerRootView style={{ flex: 1 }}>
        <Sheet onDismiss={onClose}>{children}</Sheet>
      </GestureHandlerRootView>
    </Modal>
  );
}

/** A big tappable card: label + its exact time (presets of the "Price at" sheet). */
function PresetCard({ label, sub, on, onPress, wide }: { label: string; sub?: string; on: boolean; onPress: () => void; wide?: boolean }) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={sub ? `${label}, ${sub}` : label}
      accessibilityState={{ selected: on }}
      onPress={onPress}
      style={({ pressed }) => ({ width: wide ? "100%" : "48.5%", minHeight: 62, borderRadius: 16, paddingHorizontal: 14, paddingVertical: 10, justifyContent: "center", gap: 2, backgroundColor: on ? C.purple : C.cardHi, opacity: pressed ? 0.8 : 1 })}
    >
      <Txt s={16} w="semi" c={on ? C.white : C.text} numberOfLines={1}>
        {label}
      </Txt>
      {sub ? (
        <Txt s={13} c={on ? C.white : C.muted} numberOfLines={1}>
          {sub}
        </Txt>
      ) : null}
    </Pressable>
  );
}

const CLOCK = [
  [9, 0],
  [12, 0],
  [18, 0],
  [21, 0],
] as const;

/**
 * "Price at": a few big presets, or a day + time of your own. Device time zone; the summary says when, in words.
 * `leadMinutes` is the server's floor (`minLeadMinutes`: under 60 only in demo mode).
 */
export function WhenSheet(props: { visible: boolean; title: string; value: string | null; min?: string | null; leadMinutes?: number; onClose: () => void; onPick: (iso: string) => void }) {
  // The body mounts each time the sheet opens, so it starts from the current time and the picked value.
  return (
    <SheetModal visible={props.visible} onClose={props.onClose}>
      {props.visible ? <WhenBody {...props} /> : null}
    </SheetModal>
  );
}

function WhenBody({ title, value, min, leadMinutes = 60, onClose, onPick }: { title: string; value: string | null; min?: string | null; leadMinutes?: number; onClose: () => void; onPick: (iso: string) => void }) {
  const [now] = React.useState(() => new Date());
  const minDate = React.useMemo(() => (min ? new Date(min) : null), [min]);
  const list = React.useMemo(() => presets(now, leadMinutes, minDate), [now, leadMinutes, minDate]);
  const [at, setAt] = React.useState<Date | null>(() => (value ? new Date(value) : null));
  // A preset key, "custom", or null (nothing picked yet).
  const [mode, setMode] = React.useState<string | null>(() => (value ? "custom" : null));

  const floor = earliest(now, leadMinutes, minDate);
  const custom = mode === "custom";
  const shown = at ?? (custom ? ceilTo(floor + 30 * 60_000, 30) : null);
  const ok = !!shown && shown.getTime() >= floor;
  const sum = shown ? summary(shown, now) : null;
  const dayList = React.useMemo(() => days(now, 30), [now]);

  const openCustom = () => {
    setMode("custom");
    if (!at) setAt(ceilTo(floor + 30 * 60_000, 30));
  };
  const step = (mins: number) => shown && setAt(new Date(shown.getTime() + mins * 60_000));
  const zone = localZone();

  return (
    <>
      <Txt w="display" s={24}>
        {title}
      </Txt>
      <View accessibilityRole="radiogroup" style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", rowGap: 10 }}>
        {list.map((p) => (
          <PresetCard key={p.key} label={p.label} sub={presetSub(p.at, now)} on={mode === p.key} onPress={() => (setMode(p.key), setAt(p.at))} />
        ))}
        <PresetCard wide label="Pick a day and time" on={custom} onPress={openCustom} />
      </View>

      {custom && shown ? (
        <View style={{ gap: 12 }}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingHorizontal: 20 }} style={{ marginHorizontal: -20, flexGrow: 0 }}>
            {dayList.map((d) => {
              const on = startOfDay(shown).getTime() === d.getTime();
              const name = dayName(d, now);
              return (
                <Pressable key={d.getTime()} accessibilityRole="button" accessibilityLabel={`${name}, ${monthDay(d)}`} accessibilityState={{ selected: on }} onPress={() => setAt(withDay(shown, d))} style={({ pressed }) => ({ minWidth: 72, height: 58, paddingHorizontal: 12, borderRadius: 14, alignItems: "center", justifyContent: "center", gap: 2, backgroundColor: on ? C.purple : C.cardHi, opacity: pressed ? 0.8 : 1 })}>
                  <Txt s={15} w="semi" c={on ? C.white : C.text} numberOfLines={1}>
                    {name}
                  </Txt>
                  <Txt s={13} c={on ? C.white : C.muted} numberOfLines={1}>
                    {monthDay(d)}
                  </Txt>
                </Pressable>
              );
            })}
          </ScrollView>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", backgroundColor: C.night, borderRadius: 16, padding: 10 }}>
            <RoundBtn label="15 minutes earlier" bg={C.cardHi} onPress={() => step(-15)}>
              <Txt w="display" s={24}>
                −
              </Txt>
            </RoundBtn>
            <Txt w="display" s={34} accessibilityLabel={`Time ${hhmm(shown)}`}>
              {hhmm(shown)}
            </Txt>
            <RoundBtn label="15 minutes later" bg={C.cardHi} onPress={() => step(15)}>
              <Txt w="display" s={24}>
                +
              </Txt>
            </RoundBtn>
          </View>
          <View style={{ flexDirection: "row", gap: 8 }}>
            {CLOCK.map(([h, m]) => {
              const on = shown.getHours() === h && shown.getMinutes() === m;
              return (
                <Pressable key={h} accessibilityRole="button" accessibilityLabel={`At ${p2(h)}:${p2(m)}`} accessibilityState={{ selected: on }} onPress={() => setAt(withTime(shown, h, m))} style={({ pressed }) => ({ flex: 1, height: 44, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: on ? C.purple : C.cardHi, opacity: pressed ? 0.8 : 1 })}>
                  <Txt s={15} w="semi" c={on ? C.white : C.text}>{`${p2(h)}:${p2(m)}`}</Txt>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}

      {sum ? (
        <View accessibilityLiveRegion="polite" style={{ backgroundColor: C.night, borderRadius: 16, paddingVertical: 12, paddingHorizontal: 16, gap: 3 }}>
          <Txt s={18} w="semi" c={ok ? C.text : C.noText}>
            {sum.main}
          </Txt>
          <Txt s={13} c={ok ? C.muted : C.noText}>
            {ok ? `${sum.sub} · ${zone}` : minDate ? "Pick a time after trading stops." : leadLine(leadMinutes)}
          </Txt>
        </View>
      ) : null}
      <Btn label="Done" h={58} r={18} fs={17} bold disabled={!ok} onPress={() => shown && (onPick(shown.toISOString()), onClose())} />
    </>
  );
}

const p2 = (n: number) => String(n).padStart(2, "0");

/** People picker for "Challenge friends": sharps by default, search results once typing. */
export function PeopleSheet({ visible, picked, onToggle, onClose }: { visible: boolean; picked: UserLite[]; onToggle: (u: UserLite) => void; onClose: () => void }) {
  const [q, setQ] = React.useState("");
  const sharps = useSharps();
  const search = useSearch(q);
  const searching = q.trim().length >= 2;
  const src = searching ? search : sharps;
  const people = (searching ? search.data?.people : sharps.data) ?? [];
  return (
    <SheetModal visible={visible} onClose={onClose}>
      <Txt w="display" s={22}>
        Challenge friends
      </Txt>
      <View style={{ height: 48, borderRadius: 14, backgroundColor: C.night, flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 14 }}>
        <Icon name="search" size={18} color={C.muted} />
        <TextInput value={q} onChangeText={setQ} placeholder="Search people" placeholderTextColor={C.faint} selectionColor={C.purple} autoCapitalize="none" autoCorrect={false} accessibilityLabel="Search people" style={{ flex: 1, height: 48, color: C.text, fontFamily: F.body, fontSize: 15, paddingVertical: 0 }} />
      </View>
      <ScrollView style={{ maxHeight: 320 }} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        {src.isLoading ? (
          <>
            <SkeletonRow />
            <SkeletonRow />
            <SkeletonRow />
          </>
        ) : src.isError ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Try again" onPress={() => void src.refetch()} style={{ paddingVertical: 24, minHeight: 44 }}>
            <Txt s={14} c={C.text2} center>
              Couldn't load people. Tap to try again.
            </Txt>
          </Pressable>
        ) : people.length === 0 ? (
          <Txt s={14} c={C.muted} center style={{ paddingVertical: 24 }}>
            {searching ? "Nobody by that name." : "Nobody to tag yet."}
          </Txt>
        ) : (
          people.map((u, i) => {
            const on = picked.some((t) => t.id === u.id);
            return (
              <Pressable key={u.id} accessibilityRole="checkbox" accessibilityLabel={u.handle} accessibilityState={{ checked: on }} onPress={() => onToggle({ id: u.id, handle: u.handle, avatarColor: u.avatarColor, avatarUrl: u.avatarUrl, tracked: u.tracked, sharp: u.sharp })} style={[{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12 }, i < people.length - 1 ? hair : null]}>
                <Avatar user={u} size={40} />
                <View style={{ flex: 1, gap: 3 }}>
                  <Txt s={16} w="semi" numberOfLines={1}>
                    {u.handle}
                  </Txt>
                  {u.blurb ? (
                    <Txt s={13} c={C.muted} numberOfLines={1}>
                      {u.blurb}
                    </Txt>
                  ) : null}
                </View>
                <View style={{ width: 24, height: 24, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: on ? C.purple : "transparent", borderWidth: on ? 0 : 2, borderColor: C.faint }}>{on ? <Icon name="check" size={14} color={C.white} /> : null}</View>
              </Pressable>
            );
          })
        )}
      </ScrollView>
      <Btn label="Done" h={58} r={18} fs={17} bold onPress={onClose} />
    </SheetModal>
  );
}
