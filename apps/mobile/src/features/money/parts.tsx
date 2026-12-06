/** Pieces shared by 02 Add money, 31 Wallet, 32 Withdraw, 33 Settings, 34 Coverage. */
import React from "react";
import { Pressable, View, type DimensionValue } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { ApiError } from "@/lib/api";
import { Txt } from "@/ui/kit";
import { C } from "@/ui/theme";

/** API errors already speak in the app's voice; anything else gets the screen's own short line. */
export function errText(e: unknown, fallback: string): string {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

/** Purple → green fill used on the canvas (crypto tile at 135°, coverage bar at 90°). */
export function Gradient({ w, h, r, diagonal }: { w: DimensionValue; h: number; r: number; diagonal?: boolean }) {
  const id = "g" + React.useId().replace(/[^a-zA-Z0-9]/g, "");
  return (
    <View style={{ width: w, height: h, borderRadius: r, overflow: "hidden" }}>
      <Svg width="100%" height={h}>
        <Defs>
          <LinearGradient id={id} x1="0" y1="0" x2="1" y2={diagonal ? "1" : "0"}>
            <Stop offset="0" stopColor={C.purple} />
            <Stop offset="1" stopColor={C.yes} />
          </LinearGradient>
        </Defs>
        <Rect x="0" y="0" width="100%" height={h} fill={`url(#${id})`} />
      </Svg>
    </View>
  );
}

/** 22px radio ring: 6px purple when chosen, 2px faint otherwise. */
export function Ring({ on }: { on: boolean }) {
  return <View style={{ width: 22, height: 22, borderRadius: 11, borderWidth: on ? 6 : 2, borderColor: on ? C.purple : C.faint }} />;
}

/** Row of the method card (02 Add money, 32 Withdraw): 40px tile, title (+ sub), ring. */
export function MethodRow({ tile, title, sub, selected, onPress, last, disabled }: { tile: React.ReactNode; title: string; sub?: string; selected: boolean; onPress?: () => void; last?: boolean; disabled?: boolean }) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={sub ? `${title}, ${sub}` : title}
      accessibilityState={{ selected, disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[{ flexDirection: "row", alignItems: "center", gap: 14, padding: 16, opacity: disabled ? 0.45 : 1 }, last ? null : { borderBottomWidth: 1, borderBottomColor: C.line }]}
    >
      {tile}
      <View style={{ flex: 1, gap: 2 }}>
        <Txt s={16} w="semi">
          {title}
        </Txt>
        {sub ? (
          <Txt s={13} c={C.muted}>
            {sub}
          </Txt>
        ) : null}
      </View>
      <Ring on={selected} />
    </Pressable>
  );
}

/** 40px rounded tile that holds a method icon. */
export function Tile({ bg, children }: { bg: string; children?: React.ReactNode }) {
  return <View style={{ width: 40, height: 40, borderRadius: 12, backgroundColor: bg, alignItems: "center", justifyContent: "center" }}>{children}</View>;
}

/** "Couldn't load. Try again" — a short line with a retry, in the screen's voice. */
export function RetryLine({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <View style={{ alignItems: "center", gap: 4, paddingVertical: 16 }}>
      <Txt s={14} c={C.muted} center>
        {text}
      </Txt>
      <Pressable accessibilityRole="button" accessibilityLabel="Try again" onPress={onRetry} hitSlop={12} style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 12 }}>
        <Txt s={15} w="semi" c={C.purpleText}>
          Try again
        </Txt>
      </Pressable>
    </View>
  );
}
