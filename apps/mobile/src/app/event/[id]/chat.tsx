/** 11 Market chat. */
import React from "react";
import { FlatList, KeyboardAvoidingView, Platform, Pressable, TextInput, View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import type { Comment, EventDetail } from "@forefi/shared-types";
import { C, F, sideText, sideTint } from "@/ui/theme";
import { Avatar, Header, Screen, SkeletonRow, Txt, useBottomPad } from "@/ui/kit";
import { Icon } from "@/ui/icons";
import { api } from "@/lib/api";
import { K, queryClient, useComments, useEvent, useMe } from "@/lib/queries";
import { ago, usd } from "@/lib/format";
import { Retry, YN, toEvent, toUser } from "@/features/discover/shared";

function Message({ c }: { c: Comment }) {
  if (c.mine) {
    return (
      <View style={{ alignSelf: "flex-end", maxWidth: 260, paddingVertical: 12, paddingHorizontal: 14, borderTopLeftRadius: 18, borderTopRightRadius: 18, borderBottomRightRadius: 4, borderBottomLeftRadius: 18, backgroundColor: C.purple }}>
        <Txt s={15} lh={1.4} c={C.white}>
          {c.body}
        </Txt>
      </View>
    );
  }
  return (
    <View style={{ flexDirection: "row", gap: 10 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={`${c.user.handle}, profile`} hitSlop={4} onPress={() => toUser(c.user.id)}>
        <Avatar user={c.user} size={36} fs={14} />
      </Pressable>
      <View style={{ flex: 1, gap: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <Txt s={13} w="semi" numberOfLines={1} style={{ flexShrink: 1 }}>
            {c.user.handle}
          </Txt>
          {c.stake ? (
            <View style={{ paddingVertical: 2, paddingHorizontal: 6, borderRadius: 6, backgroundColor: sideTint(c.stake.outcome) }}>
              <Txt s={12} w="bold" c={sideText(c.stake.outcome)}>
                {YN(c.stake.outcome)} {usd(c.stake.usd, { trimZero: true })}
              </Txt>
            </View>
          ) : null}
          <Txt s={13} c={C.muted}>
            {ago(c.at)}
          </Txt>
        </View>
        <Txt s={15} lh={1.4}>
          {c.body}
        </Txt>
      </View>
    </View>
  );
}

export default function Chat() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const bottom = useBottomPad(30);
  const event = useEvent(id);
  const comments = useComments(id);
  const me = useMe();
  const [text, setText] = React.useState("");
  const [failed, setFailed] = React.useState(false);
  const list = React.useRef<FlatList<Comment>>(null);

  const data = React.useMemo(() => [...(comments.data ?? [])].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime()), [comments.data]);
  const market = event.data?.markets[0];
  const body = text.trim();

  const send = async () => {
    if (!id || !body) return;
    const key = K.comments(id);
    const tmp: Comment = {
      id: `tmp-${Date.now()}`,
      user: me.data ?? { id: "", handle: "", avatarColor: C.yes, tracked: false },
      body,
      stake: null,
      mine: true,
      at: new Date().toISOString(),
    };
    setText("");
    setFailed(false);
    queryClient.setQueryData<Comment[]>(key, (d) => [...(d ?? []), tmp]);
    try {
      const saved = await api.comment(id, body);
      queryClient.setQueryData<Comment[]>(key, (d) => (d ?? []).map((c) => (c.id === tmp.id ? saved : c)));
      queryClient.setQueryData<EventDetail>(K.event(id), (e) => (e ? { ...e, commentCount: e.commentCount + 1 } : e));
    } catch {
      queryClient.setQueryData<Comment[]>(key, (d) => (d ?? []).filter((c) => c.id !== tmp.id));
      setText(body);
      setFailed(true);
    }
  };

  return (
    <Screen>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <Header title="Chat" fallback={id ? `/event/${id}` : "/"} />
        {event.data ? (
          <Pressable accessibilityRole="button" accessibilityLabel={`${event.data.title}, ${market ? `${market.chance}%` : ""}`} onPress={() => toEvent(event.data.id)} style={{ marginTop: 4, marginHorizontal: 16, paddingVertical: 12, paddingHorizontal: 14, borderRadius: 16, backgroundColor: C.card, flexDirection: "row", alignItems: "center", gap: 12 }}>
            <Txt s={14} w="semi" style={{ flex: 1 }} numberOfLines={2}>
              {event.data.title}
            </Txt>
            {market ? (
              <Txt w="display" s={20} c={C.yes}>
                {market.chance}%
              </Txt>
            ) : null}
          </Pressable>
        ) : null}

        <FlatList
          ref={list}
          data={data}
          keyExtractor={(c) => c.id}
          renderItem={({ item }) => <Message c={item} />}
          style={{ flex: 1 }}
          contentContainerStyle={{ paddingTop: 16, paddingHorizontal: 16, paddingBottom: 8, gap: 16 }}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          onContentSizeChange={() => list.current?.scrollToEnd({ animated: true })}
          ListEmptyComponent={
            comments.isPending ? (
              <View>
                <SkeletonRow />
                <SkeletonRow />
                <SkeletonRow />
              </View>
            ) : comments.isError ? (
              <Retry line="Couldn't load the chat." onRetry={() => void comments.refetch()} />
            ) : (
              <Txt s={15} c={C.text2} center style={{ paddingVertical: 28 }}>
                Quiet in here. Say something.
              </Txt>
            )
          }
        />

        {failed ? (
          <Txt s={13} c={C.noText} style={{ paddingHorizontal: 20, paddingTop: 4 }}>
            Didn't send. Try again.
          </Txt>
        ) : null}
        <View style={{ paddingTop: 10, paddingHorizontal: 16, paddingBottom: bottom, flexDirection: "row", alignItems: "center", gap: 10 }}>
          <View style={{ flex: 1, height: 48, borderRadius: 24, backgroundColor: C.card, flexDirection: "row", alignItems: "center", paddingHorizontal: 16 }}>
            <TextInput
              value={text}
              onChangeText={setText}
              placeholder="Say something"
              placeholderTextColor={C.muted}
              selectionColor={C.purple}
              accessibilityLabel="Message"
              returnKeyType="send"
              submitBehavior="submit"
              onSubmitEditing={() => void send()}
              maxLength={500}
              style={[{ flex: 1, minWidth: 0, height: 44, padding: 0, color: C.text, fontFamily: F.body, fontSize: 15 }, { outlineStyle: "none" } as never]}
            />
          </View>
          <Pressable accessibilityRole="button" accessibilityLabel="Send" accessibilityState={{ disabled: !body }} disabled={!body} onPress={() => void send()} style={({ pressed }) => ({ width: 48, height: 48, borderRadius: 24, backgroundColor: C.purple, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.8 : 1 })}>
            <Icon name="arrow" size={20} color={C.white} />
          </Pressable>
        </View>
      </KeyboardAvoidingView>
    </Screen>
  );
}
