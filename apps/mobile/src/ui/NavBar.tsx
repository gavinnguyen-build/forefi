/**
 * Main nav bar, exactly as on the canvas: 84px, hairline on top, five 44px
 * targets — Home · Explore · [+] · Portfolio · me. Active = purple-text stroke;
 * Home is filled purple when active (06 Feed).
 */
import React from "react";
import { Pressable, View } from "react-native";
import { router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { C } from "./theme";
import { Icon } from "./icons";
import { AvatarFace } from "./kit";

export type NavKey = "home" | "explore" | "portfolio" | "me";

export function NavBar({ active, me, onNavigate }: { active: NavKey; me?: { id?: string; handle: string; avatarColor: string; avatarUrl?: string | null } | null; onNavigate: (k: NavKey) => void }) {
  const insets = useSafeAreaInsets();
  const padBottom = Math.max(insets.bottom, 24);
  const item = (k: NavKey, label: string, child: React.ReactNode) => (
    <Pressable key={k} accessibilityRole="tab" accessibilityLabel={label} accessibilityState={{ selected: active === k }} onPress={() => onNavigate(k)} hitSlop={4} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
      {child}
    </Pressable>
  );
  const col = (k: NavKey) => (active === k ? C.purpleText : C.muted);
  return (
    <View accessibilityRole="tablist" style={{ height: 60 + padBottom, paddingTop: 10, paddingHorizontal: 20, paddingBottom: padBottom, backgroundColor: C.night, borderTopWidth: 1, borderTopColor: C.line, flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
      {item("home", "Home", active === "home" ? <Icon name="home" size={24} color={C.purple} filled /> : <Icon name="home" size={24} color={C.muted} />)}
      {item("explore", "Explore", <Icon name="search" size={24} color={col("explore")} />)}
      <Pressable accessibilityRole="button" accessibilityLabel="Open a market" onPress={() => router.push("/create" as never)} style={({ pressed }) => ({ width: 56, height: 44, borderRadius: 16, backgroundColor: C.purple, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.8 : 1 })}>
        <Icon name="plus" size={22} color={C.white} />
      </Pressable>
      {item("portfolio", "Portfolio", <Icon name="portfolio" size={24} color={col("portfolio")} />)}
      {item(
        "me",
        "Profile",
        <View style={{ width: 28, height: 28, borderRadius: 14, backgroundColor: me?.avatarColor ?? C.yes, alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
          {me ? <AvatarFace user={me} size={28} /> : null}
        </View>,
      )}
    </View>
  );
}
