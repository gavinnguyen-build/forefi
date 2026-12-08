/**
 * Shared building blocks. Sizes, radii and colours are the ones on the canvas
 * (design/*.dc.html); screens compose these instead of restyling.
 */
import React from "react";
import {
  ActivityIndicator,
  Image,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ImageStyle,
  type PressableProps,
  type StyleProp,
  type TextProps,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import { router } from "expo-router";
import { Platform as RNPlatform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { C, F } from "./theme";
import { Icon, type IconName } from "./icons";
import { FoxAvatar } from "./foxAvatar";

export const FI = require("../../assets/fi.png");
export const LOGO = require("../../assets/logo.png");
/** fi.png is 584×464, logo.png is 943×317. */
const FI_RATIO = 464 / 584;
const LOGO_RATIO = 317 / 943;

// ───────────── text ─────────────
type Weight = "body" | "med" | "semi" | "bold" | "display";
export interface TxtProps extends TextProps {
  /** font size */
  s?: number;
  w?: Weight;
  c?: string;
  lh?: number;
  center?: boolean;
}
/** Inter by default; `w="display"` = Fredoka 700. */
export function Txt({ s = 15, w = "body", c = C.text, lh, center, style, ...rest }: TxtProps) {
  return (
    <Text
      {...rest}
      style={[
        { fontFamily: F[w], fontSize: s, color: c },
        lh ? { lineHeight: Math.round(s * lh) } : null,
        center ? { textAlign: "center" } : null,
        style,
      ]}
    />
  );
}

// ───────────── layout ─────────────
/** Top padding that matches the canvas (52px on a 47px-status-bar phone). */
/**
 * Safe-area insets. Native gets the device's real insets (notch / Dynamic Island, home indicator).
 * The web build is shown in a 390×844 iPhone frame without real insets, so it reserves the same space
 * an iPhone with a Dynamic Island needs (59 top, 34 bottom) — content never sits under the camera.
 */
export const PHONE_TOP_INSET = 59;
export const PHONE_BOTTOM_INSET = 34;
export function useInsets(): { top: number; bottom: number } {
  const i = useSafeAreaInsets();
  if (RNPlatform.OS === "web") return { top: Math.max(i.top, PHONE_TOP_INSET), bottom: Math.max(i.bottom, PHONE_BOTTOM_INSET) };
  return { top: i.top, bottom: i.bottom };
}
/** Top padding below the status bar / camera area. */
export function useTopPad(extra = 5): number {
  const i = useInsets();
  return Math.max(i.top, 20) + extra;
}
export function useBottomPad(min = 30): number {
  const i = useInsets();
  return Math.max(i.bottom + 8, min);
}

export function Screen({ children, style, dim }: { children: React.ReactNode; style?: StyleProp<ViewStyle>; dim?: boolean }) {
  return <View style={[{ flex: 1, backgroundColor: dim ? C.sheetDim : C.night }, style]}>{children}</View>;
}

/** 44px round button on card background (back, share, watch, settings…). */
export function RoundBtn({ icon, onPress, label, color = C.text, bg = C.card, children }: { icon?: IconName; onPress?: () => void; label: string; color?: string; bg?: string; children?: React.ReactNode }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} hitSlop={6} style={({ pressed }) => [st.round, { backgroundColor: bg, opacity: pressed ? 0.7 : 1 }]}>
      {icon ? <Icon name={icon} color={color} /> : null}
      {children}
    </Pressable>
  );
}

export function goBack(fallback: string = "/") {
  if (router.canGoBack()) router.back();
  else router.replace(fallback as never);
}

/** Back button + Fredoka title row (screens 02, 11, 13, 16, 21…). `close` swaps the arrow for ✕ (24 Create). */
export function Header({ title, onBack, close, right, fallback }: { title?: string; onBack?: () => void; close?: boolean; right?: React.ReactNode; fallback?: string }) {
  const top = useTopPad();
  return (
    <View style={{ paddingTop: top, paddingHorizontal: 16, paddingBottom: 8, flexDirection: "row", alignItems: "center", gap: 12 }}>
      <RoundBtn icon={close ? "close" : "back"} label={close ? "Close" : "Back"} onPress={onBack ?? (() => goBack(fallback))} />
      {title ? (
        <Txt w="display" s={24} style={{ flex: 1 }} numberOfLines={1}>
          {title}
        </Txt>
      ) : (
        <View style={{ flex: 1 }} />
      )}
      {right}
    </View>
  );
}

// ───────────── buttons ─────────────
type BtnKind = "purple" | "light" | "ghost" | "muted" | "yes" | "no" | "text";
const BTN: Record<BtnKind, { bg: string; fg: string }> = {
  purple: { bg: C.purple, fg: C.white },
  light: { bg: C.text, fg: C.night },
  ghost: { bg: C.card, fg: C.text },
  muted: { bg: C.cardHi, fg: C.text },
  yes: { bg: C.yes, fg: C.night },
  no: { bg: C.no, fg: C.night },
  text: { bg: "transparent", fg: C.muted },
};
export interface BtnProps extends Omit<PressableProps, "style" | "children"> {
  label: string;
  kind?: BtnKind;
  /** canvas heights: 56 primary, 58 pay, 52/54 secondary, 48 text, 44 card action */
  h?: number;
  r?: number;
  fs?: number;
  bold?: boolean;
  loading?: boolean;
  left?: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  fg?: string;
}
export function Btn({ label, kind = "purple", h = 56, r, fs, bold, loading, left, style, disabled, fg, ...rest }: BtnProps) {
  const k = BTN[kind];
  const radius = r ?? (h >= 56 ? 18 : h >= 50 ? 16 : 14);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled || loading}
      {...rest}
      style={({ pressed }) => [
        { height: h, borderRadius: radius, backgroundColor: k.bg, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 10, opacity: disabled ? 0.45 : pressed ? 0.8 : 1 },
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator color={fg ?? k.fg} />
      ) : (
        <>
          {left}
          <Txt s={fs ?? (h >= 56 ? 17 : h >= 50 ? 16 : 15)} w={bold ? "bold" : kind === "text" ? "med" : "semi"} c={fg ?? k.fg}>
            {label}
          </Txt>
        </>
      )}
    </Pressable>
  );
}

/** Amount / choice chip (40px high, radius 12). Selected = purple. `fs`: 15 on 02/12/15, 16 on 21/26/30. */
export function Chip({ label, selected, onPress, h = 40, fs = 15, style }: { label: string; selected?: boolean; onPress?: () => void; h?: number; fs?: number; style?: StyleProp<ViewStyle> }) {
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ selected: !!selected }} onPress={onPress} style={({ pressed }) => [{ flex: 1, height: h, borderRadius: 12, backgroundColor: selected ? C.purple : C.cardHi, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.8 : 1 }, style]}>
      <Txt s={fs} w="semi" c={selected ? C.white : C.text}>
        {label}
      </Txt>
    </Pressable>
  );
}

/** Category pills on Explore (padding 9×14, radius 12). */
export function Pill({ label, selected, onPress }: { label: string; selected?: boolean; onPress?: () => void }) {
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityState={{ selected: !!selected }} style={{ paddingVertical: 9, paddingHorizontal: 14, borderRadius: 12, backgroundColor: selected ? C.purple : C.card }}>
      <Txt s={14} w="semi" c={selected ? C.white : C.text}>
        {label}
      </Txt>
    </Pressable>
  );
}

/** Small tag: "Crypto", "Ends Dec 31", "CREW", "SHARP". */
export function Tag({ label, tone = "card" }: { label: string; tone?: "card" | "purple" | "yes" | "no" }) {
  const m = { card: [C.card, C.text2], purple: [C.purpleTint, C.purpleText], yes: [C.yesTint, C.yes], no: [C.noTint, C.noText] }[tone] as [string, string];
  return (
    <View style={{ paddingVertical: 4, paddingHorizontal: tone === "card" ? 10 : 8, borderRadius: tone === "card" ? 10 : 8, backgroundColor: m[0], alignSelf: "flex-start" }}>
      <Txt s={12} w="semi" c={m[1]}>
        {label}
      </Txt>
    </View>
  );
}

/** "DEMO" tag on cards and market headers for demo markets (World served by the local mock: `EventCard.demo`). */
export function DemoTag() {
  return <Tag label="DEMO" tone="purple" />;
}

/** Underlined text tabs ("Following / For you / Live", "Open · 4 / Settled / Made by me"). */
export function Tabs<T extends string>({ items, value, onChange, size = 16, border, pad = 6 }: { items: { key: T; label: string }[]; value: T; onChange: (k: T) => void; size?: number; border?: boolean; pad?: number }) {
  return (
    <View style={[{ flexDirection: "row", gap: 20 }, border ? { borderBottomWidth: 1, borderBottomColor: C.line } : null]}>
      {items.map((it) => {
        const on = it.key === value;
        return (
          <Pressable key={it.key} onPress={() => onChange(it.key)} accessibilityRole="tab" accessibilityState={{ selected: on }} style={{ paddingBottom: pad, borderBottomWidth: 2, borderBottomColor: on ? C.purple : "transparent" }}>
            <Txt s={size} w="semi" c={on ? C.text : C.muted}>
              {it.label}
            </Txt>
          </Pressable>
        );
      })}
    </View>
  );
}

/** Switch from 21 Auto-copy / 33 Settings: 50×30 green track, 3px inset, dark 24px knob. */
export function Toggle({ value, onChange, label }: { value: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <Pressable accessibilityRole="switch" accessibilityLabel={label} accessibilityState={{ checked: value }} onPress={() => onChange(!value)} style={{ width: 50, height: 30, borderRadius: 15, backgroundColor: value ? C.yes : C.line2, padding: 3, alignItems: value ? "flex-end" : "flex-start", justifyContent: "center" }}>
      <View style={{ width: 24, height: 24, borderRadius: 12, backgroundColor: C.night }} />
    </Pressable>
  );
}

// ───────────── people ─────────────
type AvatarUser = { id?: string; handle: string; avatarColor: string; avatarUrl?: string | null };

/**
 * Round user picture. Uploaded `avatarUrl` wins; otherwise a generated fox (seed = user id, base hue = avatarColor).
 * `fs` is kept for callers from the letter-avatar days and no longer used.
 */
export function Avatar({ user, size = 40, ring }: { user: AvatarUser; size?: number; fs?: number; ring?: string }) {
  const base: ViewStyle = { width: size, height: size, borderRadius: size / 2, backgroundColor: user.avatarColor, alignItems: "center", justifyContent: "center", overflow: "hidden" };
  const ringStyle: ViewStyle | null = ring ? { borderWidth: 2, borderColor: ring } : null;
  const inner = ring ? size - 4 : size;
  return (
    <View style={[base, ringStyle]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <AvatarFace user={user} size={inner} />
    </View>
  );
}

/** Just the picture (no circle) — for screens that draw their own circle (podium, rows, chips). */
export function AvatarFace({ user, size }: { user: AvatarUser; size: number }) {
  const [broken, setBroken] = React.useState(false);
  if (user.avatarUrl && !broken) return <Image source={{ uri: user.avatarUrl }} style={{ width: size, height: size }} onError={() => setBroken(true)} />;
  return <FoxAvatar seed={user.id || user.handle} color={user.avatarColor} size={size} />;
}

/** Overlapping avatars ("9 friends in", "7 friends hold YES"). */
export function AvatarStack({ users, size = 20, ring = C.card }: { users: AvatarUser[]; size?: number; ring?: string }) {
  return (
    <View style={{ flexDirection: "row" }}>
      {users.slice(0, 3).map((u, i) => (
        <View key={u.handle + i} style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: u.avatarColor, borderWidth: 2, borderColor: ring, marginLeft: i === 0 ? 0 : size >= 28 ? -8 : -6, overflow: "hidden" }}>
          <AvatarFace user={u} size={size - 4} />
        </View>
      ))}
    </View>
  );
}

// ───────────── brand ─────────────
/** Fi the fox. `w` = rendered width, as on the canvas (220 sign-in, 168 success, 150 order, 130 empty, 53 inline). */
export function Fi({ w, style }: { w: number; style?: StyleProp<ImageStyle> }) {
  return <Image source={FI} accessibilityLabel="Fi, the Forefi fox" style={[{ width: w, height: Math.round(w * FI_RATIO) }, style]} resizeMode="contain" />;
}
export function Logo({ h, w }: { h?: number; w?: number }) {
  const width = w ?? Math.round((h ?? 32) / LOGO_RATIO);
  const height = h ?? Math.round(width * LOGO_RATIO);
  return <Image source={LOGO} accessibilityLabel="forefi" style={{ width, height }} resizeMode="contain" />;
}

// ───────────── states ─────────────
/** Loading card from 05 Feed · empty & loading. */
export function SkeletonCard() {
  return (
    <View accessibilityElementsHidden style={{ backgroundColor: C.card, borderRadius: 22, padding: 16, gap: 14 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <View style={{ width: 40, height: 40, borderRadius: 20, backgroundColor: C.cardHi }} />
        <View style={{ flex: 1, gap: 8 }}>
          <View style={{ width: "60%", height: 12, borderRadius: 6, backgroundColor: C.cardHi }} />
          <View style={{ width: "30%", height: 10, borderRadius: 5, backgroundColor: C.line }} />
        </View>
      </View>
      <View style={{ height: 70, borderRadius: 16, backgroundColor: C.line }} />
      <View style={{ height: 44, borderRadius: 14, backgroundColor: C.cardHi }} />
    </View>
  );
}
/** Loading row for lists (Explore, Search, Portfolio). */
export function SkeletonRow() {
  return (
    <View accessibilityElementsHidden style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12 }}>
      <View style={{ width: 44, height: 44, borderRadius: 12, backgroundColor: C.cardHi }} />
      <View style={{ flex: 1, gap: 8 }}>
        <View style={{ width: "70%", height: 12, borderRadius: 6, backgroundColor: C.cardHi }} />
        <View style={{ width: "35%", height: 10, borderRadius: 5, backgroundColor: C.line }} />
      </View>
      <View style={{ width: 40, height: 18, borderRadius: 6, backgroundColor: C.cardHi }} />
    </View>
  );
}

/** Fi + title + line + one action, in a card (05 "Quiet in here"). */
export function EmptyCard({ title, body, action, onAction }: { title: string; body?: string; action?: string; onAction?: () => void }) {
  return (
    <View style={{ backgroundColor: C.card, borderRadius: 22, paddingVertical: 28, paddingHorizontal: 20, alignItems: "center", gap: 12 }}>
      <Fi w={130} />
      <Txt w="display" s={24} center>
        {title}
      </Txt>
      {body ? (
        <Txt s={15} c={C.text2} center>
          {body}
        </Txt>
      ) : null}
      {action ? <Btn label={action} h={50} fs={16} onPress={onAction} style={{ alignSelf: "stretch" }} /> : null}
    </View>
  );
}

/** Thin line between list rows. */
export const hair: ViewStyle = { borderBottomWidth: 1, borderBottomColor: C.line };

const st = StyleSheet.create({
  round: { width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center" },
});

export type { TextStyle };
