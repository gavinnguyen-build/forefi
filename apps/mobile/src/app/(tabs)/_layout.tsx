import React from "react";
import { Tabs } from "expo-router";
import { NavBar, type NavKey } from "@/ui/NavBar";
import { useMe } from "@/lib/queries";
import { C } from "@/ui/theme";

const ROUTE: Record<NavKey, string> = { home: "index", explore: "explore", portfolio: "portfolio", me: "me" };
const KEY: Record<string, NavKey> = { index: "home", explore: "explore", portfolio: "portfolio", me: "me" };

export default function TabsLayout() {
  const me = useMe();
  return (
    <Tabs
      screenOptions={{ headerShown: false, sceneStyle: { backgroundColor: C.night } }}
      tabBar={({ state, navigateToTab }) => (
        <NavBar
          active={KEY[state.routes[state.index]?.name ?? "index"] ?? "home"}
          me={me.data}
          onNavigate={(k: NavKey) => {
            const r = state.routes.find((x) => x.name === ROUTE[k]);
            if (r) navigateToTab(r.key);
          }}
        />
      )}
    >
      <Tabs.Screen name="index" />
      <Tabs.Screen name="explore" />
      <Tabs.Screen name="portfolio" />
      <Tabs.Screen name="me" />
    </Tabs>
  );
}
