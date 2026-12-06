/** Bottom-sheet pieces for 12 Buy / 15 Sell: sheet shell, keypad, slide-to-confirm. */
import React from "react";
import { Platform, Pressable, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { runOnJS, useAnimatedStyle, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import * as Haptics from "expo-haptics";
import { C, F } from "./theme";
import { Txt, useBottomPad } from "./kit";
import { Icon } from "./icons";

export function haptic(kind: "tap" | "success" | "error" = "tap") {
  if (Platform.OS === "web") return;
  if (kind === "tap") void Haptics.selectionAsync();
  else void Haptics.notificationAsync(kind === "success" ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Error);
}

/**
 * Sheet over a dimmed screen: the question sits above in faint text, the card
 * has 28px top corners and a 40×5 grabber (12 Buy, 15 Sell).
 */
export function Sheet({ caption, captionColor = C.faint, gap = 14, onDismiss, children }: { caption?: string; captionColor?: string; gap?: number; onDismiss?: () => void; children: React.ReactNode }) {
  const bottom = useBottomPad(30);
  return (
    <View style={{ flex: 1, backgroundColor: C.sheetDim, justifyContent: "flex-end" }}>
      <Pressable style={{ flex: 1 }} onPress={onDismiss} accessibilityLabel="Close" />
      {caption ? (
        <Txt s={14} c={captionColor} style={{ paddingHorizontal: 24, paddingBottom: 16 }}>
          {caption}
        </Txt>
      ) : null}
      <View style={{ backgroundColor: C.card, borderTopLeftRadius: 28, borderTopRightRadius: 28, paddingTop: 10, paddingHorizontal: 20, paddingBottom: bottom, gap }}>
        <View style={{ alignSelf: "center", width: 40, height: 5, borderRadius: 3, backgroundColor: C.line2 }} />
        {children}
      </View>
    </View>
  );
}

const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", ".", "0", "del"] as const;

/** Same rules as the canvas prototype: max 7 chars, one dot, leading zero replaced. */
export function applyKey(amount: string, k: string): string {
  let a = amount;
  if (k === "del") a = a.slice(0, -1);
  else if (k === ".") {
    if (!a.includes(".")) a = (a || "0") + ".";
  } else {
    if (a.includes(".") && a.split(".")[1]!.length >= 2) return amount;
    a = (a === "0" ? "" : a) + k;
  }
  if (a.length > 7) return amount;
  return a || "0";
}

/** 3×4 keypad, 50px keys, 4px gaps, Fredoka 24. */
export function Keypad({ onKey }: { onKey: (k: string) => void }) {
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
      {KEYS.map((k) => (
        <Pressable
          key={k}
          accessibilityRole="button"
          accessibilityLabel={k === "del" ? "Delete" : k}
          onPress={() => {
            haptic();
            onKey(k);
          }}
          style={({ pressed }) => ({ flexBasis: "30%", flexGrow: 1, height: 50, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? C.cardHi : "transparent" })}
        >
          <Txt s={24} style={{ fontFamily: F.display }}>
            {k === "del" ? "⌫" : k}
          </Txt>
        </Pressable>
      ))}
    </View>
  );
}

/**
 * "Slide to buy YES" — 60 high pill, 48 dark knob with an arrow. Drag the knob
 * to the end to confirm; it springs back otherwise. Enter/Space or a
 * screen-reader activate also confirm (accessibility + web).
 */
export function SlideToConfirm({ label, color, onConfirm, disabled, busy }: { label: string; color: string; onConfirm: () => void; disabled?: boolean; busy?: boolean }) {
  const [width, setWidth] = React.useState(0);
  const x = useSharedValue(0);
  const max = Math.max(0, width - 48 - 12);
  const blocked = !!disabled || !!busy;

  const fire = React.useCallback(() => {
    haptic("success");
    onConfirm();
  }, [onConfirm]);

  React.useEffect(() => {
    if (!busy) x.value = withSpring(0);
  }, [busy, x]);

  const pan = Gesture.Pan()
    .enabled(!blocked && max > 0)
    .onUpdate((e) => {
      x.value = Math.min(max, Math.max(0, e.translationX));
    })
    .onEnd(() => {
      if (x.value > max * 0.85) {
        x.value = withTiming(max, { duration: 120 });
        runOnJS(fire)();
      } else x.value = withSpring(0);
    });

  const knob = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }] }));
  const text = useAnimatedStyle(() => ({ opacity: max > 0 ? 1 - Math.min(1, x.value / (max * 0.6)) : 1 }));

  return (
    <View
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      accessible
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: blocked }}
      onAccessibilityTap={blocked ? undefined : fire}
      style={{ height: 60, borderRadius: 30, backgroundColor: color, padding: 6, justifyContent: "center", opacity: disabled ? 0.45 : 1 }}
    >
      {/* The label is centred in the space right of the knob, less 48 on the right (12 Buy): 6px right of centre. */}
      <Animated.View style={[{ position: "absolute", left: 12, right: 0, alignItems: "center" }, text]} pointerEvents="none">
        <Txt s={17} w="bold" c={C.night}>
          {busy ? "…" : label}
        </Txt>
      </Animated.View>
      <GestureDetector gesture={pan}>
        <Animated.View style={[{ width: 48, height: 48, borderRadius: 24, backgroundColor: C.night, alignItems: "center", justifyContent: "center" }, knob]}>
          <Icon name="arrow" size={22} />
        </Animated.View>
      </GestureDetector>
    </View>
  );
}
