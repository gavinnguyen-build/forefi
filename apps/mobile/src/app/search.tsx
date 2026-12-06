/** 08 Search results. */
import React from "react";
import { FlatList, Pressable, TextInput, View } from "react-native";
import { router } from "expo-router";
import type { EventCard, SharpPick } from "@forefi/shared-types";
import { C, F } from "@/ui/theme";
import { Avatar, Screen, SkeletonRow, Tabs, Txt, goBack, hair, useTopPad } from "@/ui/kit";
import { Icon } from "@/ui/icons";
import { NavBar, type NavKey } from "@/ui/NavBar";
import { K, queryClient, useFollow, useMe, useSearch } from "@/lib/queries";
import { count, day } from "@/lib/format";
import { EventRow, Retry, lead, toUser, useDebounced } from "@/features/discover/shared";

type Tab = "markets" | "people";
type SearchData = { markets: EventCard[]; marketsTotal: number; people: SharpPick[] };

const NAV: Record<NavKey, string> = { home: "/", explore: "/explore", portfolio: "/portfolio", me: "/me" };

function subLine(e: EventCard): string {
  if (e.isMulti) {
    const m = lead(e);
    return `${e.answerCount} answers${m ? ` · ${m.title} leads` : ""}`;
  }
  return e.closeTime ? `Ends ${day(e.closeTime)}` : "";
}

function PersonRow({ p, last, onToggle }: { p: SharpPick; last: boolean; onToggle: () => void }) {
  return (
    <View style={[{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 14 }, last ? null : hair]}>
      <Pressable accessibilityRole="button" accessibilityLabel={`${p.handle}, profile`} onPress={() => toUser(p.id)} style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Avatar user={p} size={48} fs={16} />
        <View style={{ flex: 1, gap: 3 }}>
          <Txt s={16} w="semi" numberOfLines={1}>
            {p.handle}
          </Txt>
          <Txt s={13} c={C.muted} numberOfLines={1}>
            {p.blurb}
          </Txt>
        </View>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={p.following ? `Following ${p.handle}` : `Follow ${p.handle}`}
        accessibilityState={{ selected: p.following }}
        hitSlop={{ top: 4, bottom: 4 }}
        onPress={onToggle}
        style={({ pressed }) => [
          { height: 36, borderRadius: 12, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.8 : 1 },
          p.following ? { paddingHorizontal: 14, borderWidth: 1, borderColor: C.line2 } : { paddingHorizontal: 16, backgroundColor: C.purple },
        ]}
      >
        <Txt s={14} w="semi" c={p.following ? C.text2 : C.white}>
          {p.following ? "Following" : "Follow"}
        </Txt>
      </Pressable>
    </View>
  );
}

export default function Search() {
  const top = useTopPad();
  const [text, setText] = React.useState("");
  const [tab, setTab] = React.useState<Tab>("markets");
  const q = useDebounced(text.trim(), 250);
  const active = q.length >= 2;
  const search = useSearch(q);
  const follow = useFollow();
  const me = useMe();
  const data = active ? search.data : undefined;

  const setFollowing = (userId: string, on: boolean) =>
    queryClient.setQueryData<SearchData>(K.search(q), (d) => (d ? { ...d, people: d.people.map((p) => (p.id === userId ? { ...p, following: on } : p)) } : d));

  const toggle = (p: SharpPick) => {
    const on = !p.following;
    setFollowing(p.id, on);
    follow.mutate({ userId: p.id, on }, { onError: () => setFollowing(p.id, !on) });
  };

  const tabs: { key: Tab; label: string }[] = [
    { key: "markets", label: data ? `Markets · ${count(data.marketsTotal)}` : "Markets" },
    { key: "people", label: data ? `People · ${count(data.people.length)}` : "People" },
  ];

  const state = !active ? undefined : search.isPending ? (
    <View>
      {[0, 1, 2, 3, 4].map((i) => (
        <SkeletonRow key={i} />
      ))}
    </View>
  ) : search.isError ? (
    <Retry line="Couldn't search." onRetry={() => void search.refetch()} />
  ) : (
    <Txt s={15} c={C.text2} center style={{ paddingVertical: 28 }}>
      {tab === "markets" ? "No markets found." : "No one found."}
    </Txt>
  );

  const listProps = {
    style: { flex: 1 },
    contentContainerStyle: { paddingTop: 4, paddingHorizontal: 20, paddingBottom: 16 },
    showsVerticalScrollIndicator: false,
    keyboardShouldPersistTaps: "handled" as const,
    keyboardDismissMode: "on-drag" as const,
    ListEmptyComponent: state,
  };

  return (
    <Screen>
      <View style={{ paddingTop: top, paddingHorizontal: 20, gap: 14 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <View style={{ flex: 1, height: 48, borderRadius: 16, backgroundColor: C.card, borderWidth: 2, borderColor: C.purple, flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 14 }}>
            <Icon name="search" size={20} color={C.muted} />
            <TextInput
              value={text}
              onChangeText={setText}
              autoFocus
              autoCorrect={false}
              autoCapitalize="none"
              returnKeyType="search"
              accessibilityLabel="Search markets"
              placeholderTextColor={C.muted}
              selectionColor={C.purple}
              style={[{ flex: 1, minWidth: 0, height: 44, padding: 0, color: C.text, fontFamily: F.body, fontSize: 16 }, { outlineStyle: "none" } as never]}
            />
          </View>
          <Pressable accessibilityRole="button" accessibilityLabel="Cancel" onPress={() => goBack("/explore")} style={{ paddingVertical: 12, paddingHorizontal: 4 }}>
            <Txt s={15} w="semi" c={C.purpleText}>
              Cancel
            </Txt>
          </Pressable>
        </View>
        <Tabs items={tabs} value={tab} onChange={setTab} size={15} border pad={10} />
      </View>

      {tab === "markets" ? (
        <FlatList
          {...listProps}
          data={data?.markets ?? []}
          keyExtractor={(e) => e.id}
          renderItem={({ item, index }) => <EventRow event={item} sub={subLine(item)} iconR={11} last={index === (data?.markets.length ?? 0) - 1} />}
        />
      ) : (
        <FlatList
          {...listProps}
          data={data?.people ?? []}
          keyExtractor={(p) => p.id}
          renderItem={({ item, index }) => <PersonRow p={item} last={index === (data?.people.length ?? 0) - 1} onToggle={() => toggle(item)} />}
        />
      )}

      <NavBar active="explore" me={me.data} onNavigate={(k) => router.navigate(NAV[k] as never)} />
    </Screen>
  );
}
