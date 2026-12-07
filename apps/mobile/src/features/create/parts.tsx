/** Pieces of "Open a market" (24–27): step header, odds slider, time picker, people picker. */
import React from "react";
import { Modal, Pressable, ScrollView, TextInput, View } from "react-native";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import type { UserLite } from "@forefi/shared-types";
import { useSearch, useSharps } from "@/lib/queries";
import { C, F } from "@/ui/theme";
import { Avatar, Btn, Chip, RoundBtn, SkeletonRow, Txt, goBack, hair, useTopPad } from "@/ui/kit";
import { Icon } from "@/ui/icons";
import { Sheet } from "@/ui/trade";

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

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY_MS = 86_400_000;
const p2 = (n: number) => String(n).padStart(2, "0");
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/** Day chips + a half-hour stepper, in the device's time zone. */
export function WhenSheet({ visible, title, value, min, soonMinutes, onClose, onPick }: { visible: boolean; title: string; value: string | null; min?: string | null; soonMinutes?: number; onClose: () => void; onPick: (iso: string) => void }) {
  const initial = React.useCallback(() => {
    if (value) return new Date(value);
    const base = min ? new Date(new Date(min).getTime() + DAY_MS) : new Date(Date.now() + DAY_MS);
    base.setMinutes(0, 0, 0);
    return base;
  }, [value, min]);
  const [at, setAt] = React.useState<Date>(initial);
  React.useEffect(() => {
    if (visible) setAt(initial());
  }, [visible, initial]);

  const today = startOfDay(new Date());
  const days = React.useMemo(() => Array.from({ length: 90 }, (_, i) => new Date(today + i * DAY_MS)), [today]);
  const dayLabel = (d: Date, i: number) => (i === 0 ? "Today" : i === 1 ? "Tomorrow" : `${MONTHS[d.getMonth()]} ${d.getDate()}`);
  const setDay = (d: Date) => setAt(new Date(d.getFullYear(), d.getMonth(), d.getDate(), at.getHours(), at.getMinutes()));
  const step = (mins: number) => setAt(new Date(at.getTime() + mins * 60_000));
  const floor = Math.max(Date.now(), min ? new Date(min).getTime() : 0);
  const ok = at.getTime() > floor;
  // Demo mode only: the server allows a read time a few minutes out (minLeadMinutes < 60).
  const soon = soonMinutes !== undefined && soonMinutes < 60 ? [soonMinutes + 1, soonMinutes + 5] : [];
  const inMinutes = (m: number) => {
    const t = new Date(Date.now() + m * 60_000);
    t.setSeconds(0, 0);
    t.setMinutes(t.getMinutes() + 1);
    return t;
  };

  return (
    <SheetModal visible={visible} onClose={onClose}>
      <Txt w="display" s={22}>
        {title}
      </Txt>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingHorizontal: 20 }} style={{ marginHorizontal: -20 }}>
        {days.map((d, i) => (
          <Chip key={i} label={dayLabel(d, i)} selected={startOfDay(at) === d.getTime()} onPress={() => setDay(d)} h={44} style={{ flex: 0, paddingHorizontal: 14 }} />
        ))}
      </ScrollView>
      {soon.length ? (
        <View style={{ flexDirection: "row", gap: 8 }}>
          {soon.map((m) => (
            <Chip key={m} label={`In ${m} min`} selected={false} onPress={() => setAt(inMinutes(m))} h={44} style={{ flex: 1 }} />
          ))}
        </View>
      ) : null}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", backgroundColor: C.night, borderRadius: 16, padding: 10 }}>
        <RoundBtn label="Earlier" bg={C.cardHi} onPress={() => step(-30)}>
          <Txt w="display" s={22}>
            −
          </Txt>
        </RoundBtn>
        <Txt w="display" s={32}>{`${p2(at.getHours())}:${p2(at.getMinutes())}`}</Txt>
        <RoundBtn label="Later" bg={C.cardHi} onPress={() => step(30)}>
          <Txt w="display" s={22}>
            +
          </Txt>
        </RoundBtn>
      </View>
      {!ok ? (
        <Txt s={13} c={C.noText} center>
          {min ? "Pick a time after trading stops." : "Pick a time in the future."}
        </Txt>
      ) : null}
      <Btn label="Done" h={58} r={18} fs={17} bold disabled={!ok} onPress={() => (onPick(at.toISOString()), onClose())} />
    </SheetModal>
  );
}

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
                    <Txt s={12} c={C.muted} numberOfLines={1}>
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
