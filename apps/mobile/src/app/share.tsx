/** 18 Share. Route: /share?settlementId | ?orderId | ?user */
import React from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import * as Clipboard from "expo-clipboard";
import * as Linking from "expo-linking";
import type { Outcome } from "@forefi/shared-types";
import { C, sideText } from "@/ui/theme";
import { Btn, Fi, Header, Logo, Screen, Txt, useBottomPad } from "@/ui/kit";
import { Icon } from "@/ui/icons";
import { haptic } from "@/ui/trade";
import { useMe, useOrder, useSettlement, useUser } from "@/lib/queries";
import { pct, shares, usd, usdCompact } from "@/lib/format";
import { saveCard } from "@/features/trade/capture";
import { rowTitle, sideLabel } from "@/features/trade/flow";

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;
const at = (handle: string) => (handle.startsWith("@") ? handle : `@${handle}`);

interface Card {
  label: string;
  big: string;
  /** Text before the coloured side word. */
  line: string;
  outcome?: Outcome;
  /** Text after the coloured side word. */
  tail?: string;
  handle: string | null;
  link: string;
  /** What the X / Telegram post says. */
  say: string;
}

function Action({ label, bg, onPress, children }: { label: string; bg: string; onPress: () => void; children: React.ReactNode }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} style={({ pressed }) => ({ flex: 1, alignItems: "center", gap: 8, opacity: pressed ? 0.7 : 1 })}>
      <View style={{ width: 56, height: 56, borderRadius: 28, backgroundColor: bg, alignItems: "center", justifyContent: "center" }}>{children}</View>
      <Txt s={13} c={C.text2} center numberOfLines={1}>
        {label}
      </Txt>
    </Pressable>
  );
}

export default function Share() {
  const params = useLocalSearchParams<{ settlementId?: string; orderId?: string; user?: string }>();
  const settlementId = one(params.settlementId);
  const orderId = one(params.orderId);
  const userId = one(params.user);

  const me = useMe();
  const settlement = useSettlement(settlementId);
  const order = useOrder(settlementId ? undefined : orderId);
  const profile = useUser(settlementId || orderId ? undefined : userId);
  const bottom = useBottomPad(30);
  const cardRef = React.useRef<React.ComponentRef<typeof View>>(null);
  const [copied, setCopied] = React.useState(false);

  const mine = me.data ? at(me.data.handle) : null;
  let card: Card | null = null;
  if (settlement.data) {
    const s = settlement.data;
    const title = rowTitle(s);
    const amount = usd(s.pnl, { sign: true, trimZero: true });
    card = { label: s.won ? "Called it" : "Not this time", big: amount, line: `${title} · `, outcome: s.outcome, handle: mine, link: `https://forefi.app/e/${s.eventId}`, say: s.won ? `Called it. ${amount} on ${title}` : title };
  } else if (order.data) {
    const o = order.data;
    const title = rowTitle(o);
    const n = shares(BigInt(o.sharesFilled) > 0n ? o.sharesFilled : o.sharesEst);
    card = { label: "I'm in", big: n, line: `${title} · `, outcome: o.outcome, tail: " shares", handle: mine, link: `https://forefi.app/e/${o.eventId}`, say: `I'm in. ${n} ${sideLabel(o.outcome)} shares on ${title}` };
  } else if (profile.data) {
    const u = profile.data;
    const amount = usdCompact(u.pnl30d, true);
    // Under 10 settled bets there is no win rate yet: "New" (same rule as the profile).
    const rate = u.winRatePct == null ? null : `${pct(u.winRatePct)} wins`;
    card = { label: "Last 30 days", big: amount, line: rate ?? "New", handle: at(u.handle), link: `https://forefi.app/u/${encodeURIComponent(u.handle.replace(/^@/, ""))}`, say: `${at(u.handle)} on Forefi: ${amount} in 30 days${rate ? `, ${rate}` : ""}` };
  }

  const active = settlementId ? settlement : orderId ? order : profile;
  const failed = !card && (active.isError || (!settlementId && !orderId && !userId));

  const copy = async () => {
    if (!card) return;
    await Clipboard.setStringAsync(card.link);
    haptic("success");
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };
  const open = (url: string) => {
    void Linking.openURL(url).catch(() => void copy());
  };
  const save = async () => {
    try {
      if (await saveCard(cardRef)) return;
    } catch {
      /* fall through to the link */
    }
    await copy();
  };

  return (
    <Screen>
      <Header title="Share" />
      <ScrollView contentContainerStyle={{ flexGrow: 1, paddingTop: 12, paddingHorizontal: 24, paddingBottom: bottom, gap: 24 }} showsVerticalScrollIndicator={false}>
        {card ? (
          <>
            <View ref={cardRef} collapsable={false} style={{ borderRadius: 28, backgroundColor: C.purple, padding: 22, gap: 14, overflow: "hidden" }}>
              <View style={{ alignSelf: "flex-start" }}>
                <Logo h={28} />
              </View>
              <View style={{ flexDirection: "row", alignItems: "flex-end", justifyContent: "space-between" }}>
                <View style={{ flex: 1, gap: 6 }}>
                  <Txt s={14} w="semi" c="#F1E6FF">
                    {card.label}
                  </Txt>
                  <Txt w="display" s={56} lh={1} c={C.white} numberOfLines={1} adjustsFontSizeToFit>
                    {card.big}
                  </Txt>
                  <Txt s={14} c={C.white}>
                    {card.line}
                    {card.outcome ? (
                      <Txt s={14} w="bold" c={sideText(card.outcome)}>
                        {sideLabel(card.outcome)}
                      </Txt>
                    ) : null}
                    {card.tail}
                  </Txt>
                </View>
                <Fi w={150} />
              </View>
              <View style={{ flexDirection: "row", justifyContent: "space-between", borderTopWidth: 1, borderTopColor: "#B27BFF", paddingTop: 12 }}>
                <Txt s={13} c="#F1E6FF">
                  {card.handle ?? ""}
                </Txt>
                <Txt s={13} c="#F1E6FF">
                  forefi.app
                </Txt>
              </View>
            </View>

            <View style={{ flexDirection: "row", gap: 10 }}>
              <Action label="X" bg={C.text} onPress={() => open(`https://twitter.com/intent/tweet?text=${encodeURIComponent(card.say)}&url=${encodeURIComponent(card.link)}`)}>
                <Txt s={20} w="bold" c={C.night}>
                  X
                </Txt>
              </Action>
              <Action label="Telegram" bg="#2AABEE" onPress={() => open(`https://t.me/share/url?url=${encodeURIComponent(card.link)}&text=${encodeURIComponent(card.say)}`)}>
                <Icon name="telegram" size={24} color={C.white} />
              </Action>
              <Action label={copied ? "Copied" : "Copy link"} bg={C.cardHi} onPress={() => void copy()}>
                <Icon name="link" size={22} />
              </Action>
              <Action label="Save" bg={C.cardHi} onPress={() => void save()}>
                <Icon name="save" size={22} />
              </Action>
            </View>
          </>
        ) : failed ? (
          <View style={{ backgroundColor: C.card, borderRadius: 28, paddingVertical: 28, paddingHorizontal: 20, alignItems: "center", gap: 12 }}>
            <Fi w={130} />
            <Txt s={15} c={C.text2} center>
              Can't load this card right now.
            </Txt>
            <Btn label="Try again" h={50} fs={16} onPress={() => void active.refetch()} style={{ alignSelf: "stretch" }} />
          </View>
        ) : (
          <View accessibilityElementsHidden style={{ borderRadius: 28, backgroundColor: C.card, padding: 22, gap: 14 }}>
            <View style={{ width: 84, height: 28, borderRadius: 8, backgroundColor: C.cardHi }} />
            <View style={{ gap: 8 }}>
              <View style={{ width: 70, height: 12, borderRadius: 6, backgroundColor: C.line }} />
              <View style={{ width: 150, height: 56, borderRadius: 12, backgroundColor: C.cardHi }} />
              <View style={{ width: 180, height: 12, borderRadius: 6, backgroundColor: C.line }} />
            </View>
            <View style={{ height: 1, backgroundColor: C.line }} />
            <View style={{ width: 60, height: 12, borderRadius: 6, backgroundColor: C.line }} />
          </View>
        )}
      </ScrollView>
    </Screen>
  );
}
