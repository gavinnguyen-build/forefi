/** Pieces shared by the social screens (19–22, 28–30): stat tiles, list rows, form bits, crew-market lookup. */
import React from "react";
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, TextInput, View, type StyleProp, type TextStyle, type ViewStyle } from "react-native";
import { router } from "expo-router";
import type { ActivityRow, EventDetail, MadeRow, Order, Profile } from "@forefi/shared-types";
import { api, ApiError, newIdempotencyKey } from "@/lib/api";
import { useQueryClient } from "@tanstack/react-query";
import { K, refreshMoney, useEvent, useMe, useUser } from "@/lib/queries";
import { pct, relDay, usd, usdCompact } from "@/lib/format";
import { C, F } from "@/ui/theme";
import { AvatarFace, Btn, Fi, Txt, hair, useBottomPad } from "@/ui/kit";
import { MarketIcon } from "@/ui/market";

/** Other groups' routes are plain path strings (typed routes are off). */
export const go = (path: string) => router.push(path as never);

export const isNeg = (m: string | null | undefined) => !!m && m.trim().startsWith("-");
export const pnlColor = (m: string | null | undefined) => (isNeg(m) ? C.noText : C.yes);

/** Win rate for stat tiles and cards: "62%", or "New" until 10 bets have settled (the API sends null). */
export const winRate = (p: Pick<Profile, "winRatePct">) => (p.winRatePct == null ? "New" : pct(p.winRatePct));

/**
 * "Creator earnings · 6 markets · $1,240" card from 20 Someone's profile (also on 19 My profile → My markets).
 * On the viewer's own profile (the API sends `creatorAvailable`) it adds "Withdraw earnings":
 * Forefi pays the earned fees into the balance (docs/DECISIONS.md D5).
 */
export function CreatorEarnings({ p }: { p: Profile }) {
  return (
    <View style={{ backgroundColor: "#1F1538", borderRadius: 18, padding: 14, gap: 12 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Fi w={58} />
        <View style={{ flex: 1, gap: 2 }}>
          <Txt s={14} w="semi">
            Creator earnings
          </Txt>
          <Txt s={13} c={C.text2}>
            {p.made.length === 1 ? "1 market" : `${p.made.length} markets`}
          </Txt>
        </View>
        <Txt w="display" s={20} c={C.purpleText}>
          {usd(p.creatorEarnings, { dp: 0 })}
        </Txt>
      </View>
      {p.isMe && p.creatorAvailable != null ? <WithdrawEarnings userId={p.id} available={p.creatorAvailable} /> : null}
    </View>
  );
}

const MIN_WITHDRAW = 1_000_000n;

function WithdrawEarnings({ userId, available }: { userId: string; available: string }) {
  const qc = useQueryClient();
  const [busy, setBusy] = React.useState(false);
  const [line, setLine] = React.useState<{ text: string; ok: boolean } | null>(null);
  // One key per withdrawal: a retry after a dropped response returns the same payout, never a second one.
  const key = React.useRef<string | null>(null);
  const amount = BigInt(available);
  const enough = amount >= MIN_WITHDRAW;

  const withdraw = async () => {
    if (!enough || busy) return;
    setBusy(true);
    setLine(null);
    key.current ??= newIdempotencyKey();
    try {
      const out = await api.creatorWithdraw(key.current);
      key.current = null;
      if (out.state === "failed") {
        setLine({ text: "Couldn't send your earnings. Try again.", ok: false });
      } else {
        setLine({ text: out.state === "sent" ? `${usd(out.amount)} added to your balance.` : `${usd(out.amount)} is on its way.`, ok: true });
      }
      void qc.invalidateQueries({ queryKey: K.user(userId) });
      refreshMoney(qc);
    } catch (e) {
      if (e instanceof ApiError && e.status >= 400 && e.status < 500) key.current = null;
      setLine({ text: e instanceof ApiError && e.message ? e.message : "Couldn't send your earnings. Try again.", ok: false });
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={{ gap: 8 }}>
      <Btn label={`Withdraw earnings · ${usd(amount)}`} kind="purple" h={46} r={14} fs={15} fg={C.white} onPress={() => void withdraw()} loading={busy} disabled={!enough} />
      {line ? (
        <Txt s={14} c={line.ok ? C.yes : C.noText} center accessibilityLiveRegion="polite">
          {line.text}
        </Txt>
      ) : null}
    </View>
  );
}

/** 3-up stat tile (19 / 20): Fredoka 20 value over a 12px label. */
export function StatTile({ value, label, color = C.text, purple, onPress }: { value: string; label: string; color?: string; purple?: boolean; onPress?: () => void }) {
  const body = (
    <>
      <Txt w="display" s={20} c={color} numberOfLines={1}>
        {value}
      </Txt>
      <Txt s={13} c={purple ? C.text2 : C.muted}>
        {label}
      </Txt>
    </>
  );
  const box: ViewStyle = { flex: 1, backgroundColor: purple ? C.purpleTint : C.card, borderRadius: 16, padding: 12, gap: 2 };
  if (!onPress) return <View style={box}>{body}</View>;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`${label} ${value}`} onPress={onPress} style={({ pressed }) => [box, { opacity: pressed ? 0.8 : 1 }]}>
      {body}
    </Pressable>
  );
}

/** 46px half-width action under the stats ("Wallet · $1,284", "Follow", "Auto-copy"). */
export function HalfBtn({ label, onPress, purple, busy }: { label: string; onPress?: () => void; purple?: boolean; busy?: boolean }) {
  return <Btn label={label} kind={purple ? "purple" : "muted"} h={46} r={14} fs={15} onPress={onPress} loading={busy} fg={purple ? C.white : C.text} style={{ flex: 1 }} />;
}

const PREFIX: Record<ActivityRow["kind"], string> = { won: "Won", lost: "Lost", bought: "Bought", sold: "Sold", opened: "Opened", added: "Added", withdrew: "Withdrew", fees: "Fees" };

/** "Won · BTC above $120k", "Bought YES · ETH above $6k" — the API sends the market name only. */
export function activityTitle(row: ActivityRow): string {
  const p = PREFIX[row.kind];
  if (row.title.toLowerCase().startsWith(p.toLowerCase())) return row.title;
  const side = (row.kind === "bought" || row.kind === "sold") && row.outcome ? ` ${row.outcome.toUpperCase()}` : "";
  return `${p}${side} · ${row.title}`;
}

function activityAmount(row: ActivityRow): { text: string; color: string } | null {
  if (row.amount == null) return null;
  const abs = isNeg(row.amount) ? row.amount.trim().slice(1) : row.amount;
  if (row.kind === "won") return { text: usd(abs, { sign: true, trimZero: true }), color: C.yes };
  if (row.kind === "lost") return { text: usd(`-${abs}`, { trimZero: true }), color: C.noText };
  if (row.kind === "fees" || row.kind === "opened") return { text: `${usd(abs, { sign: true, trimZero: true })} fees`, color: C.purpleText };
  return { text: usd(abs, { trimZero: true }), color: C.text };
}

/** Activity row (19): 40px tile, title + day, amount coloured by kind. */
export function ActivityItem({ row, last }: { row: ActivityRow; last?: boolean }) {
  const amt = activityAmount(row);
  const title = activityTitle(row);
  const inner = (
    <>
      <MarketIcon imageUrl={row.imageUrl} category={row.category ?? "other"} size={40} title={row.title} />
      <View style={{ flex: 1, gap: 3 }}>
        <Txt s={14} w="semi" numberOfLines={2}>
          {title}
        </Txt>
        <Txt s={13} c={C.muted} numberOfLines={1}>
          {row.sub || relDay(row.at)}
        </Txt>
      </View>
      {amt ? (
        <Txt s={16} w="semi" c={amt.color}>
          {amt.text}
        </Txt>
      ) : null}
    </>
  );
  const st: StyleProp<ViewStyle> = [{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12 }, last ? null : hair];
  if (!row.eventId) return <View style={st}>{inner}</View>;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={title} onPress={() => go(`/event/${row.eventId}`)} style={({ pressed }) => [st, { opacity: pressed ? 0.7 : 1 }]}>
      {inner}
    </Pressable>
  );
}

/** A market someone opened, in the same row style. */
export function MadeItem({ row, last }: { row: MadeRow; last?: boolean }) {
  const fees = BigInt(row.feesEarned || "0");
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={row.title} onPress={() => go(`/event/${row.eventId}`)} style={({ pressed }) => [{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12, opacity: pressed ? 0.7 : 1 }, last ? null : hair]}>
      <MarketIcon imageUrl={row.imageUrl} category="crew" size={40} />
      <View style={{ flex: 1, gap: 3 }}>
        <Txt s={14} w="semi" numberOfLines={2}>
          {row.title}
        </Txt>
        <Txt s={13} c={C.muted} numberOfLines={1}>
          {`${Math.round(row.chance)}% · ${usdCompact(row.traded)} traded`}
        </Txt>
      </View>
      {fees > 0n ? (
        <Txt s={16} w="semi" c={C.purpleText}>
          {`${usd(row.feesEarned, { sign: true, trimZero: true })} fees`}
        </Txt>
      ) : null}
    </Pressable>
  );
}

/** Failure state: one short line and a retry. */
export function Oops({ line = "Couldn't load this.", onRetry }: { line?: string; onRetry?: () => void }) {
  return (
    <View style={{ paddingVertical: 28, alignItems: "center", gap: 12 }}>
      <Txt s={15} c={C.text2} center>
        {line}
      </Txt>
      {onRetry ? <Btn label="Try again" kind="muted" h={44} onPress={onRetry} style={{ paddingHorizontal: 20 }} /> : null}
    </View>
  );
}

export function Muted({ children }: { children: string }) {
  return (
    <Txt s={14} c={C.muted} center style={{ paddingVertical: 24 }}>
      {children}
    </Txt>
  );
}

/** Small avatar circle without a letter (leaderboard rows, challenge chips): uploaded photo or the generated fox. */
export function Dot({ user, size }: { user: { id?: string; handle?: string; avatarColor: string; avatarUrl?: string | null }; size: number }) {
  return (
    <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: user.avatarColor, overflow: "hidden" }}>
      <AvatarFace user={{ ...user, handle: user.handle ?? "" }} size={size} />
    </View>
  );
}

// ───────────── forms ─────────────
/** 13px muted label above a field. */
export function Label({ children }: { children: string }) {
  return (
    <Txt s={13} w="semi" c={C.muted}>
      {children}
    </Txt>
  );
}

/** Segmented control in a card track (22 tabs, 24 Answers, 26 Who can see it). */
export function Segmented<T extends string>({ items, value, onChange, h = 40, fs = 15 }: { items: { key: T; label: string }[]; value: T; onChange: (k: T) => void; h?: number; fs?: number }) {
  return (
    <View accessibilityRole="tablist" style={{ flexDirection: "row", backgroundColor: C.card, borderRadius: 14, padding: 4 }}>
      {items.map((it) => {
        const on = it.key === value;
        return (
          <Pressable key={it.key} accessibilityRole="tab" accessibilityLabel={it.label} accessibilityState={{ selected: on }} onPress={() => onChange(it.key)} hitSlop={{ top: 4, bottom: 4 }} style={{ flex: 1, height: h, borderRadius: 11, backgroundColor: on ? C.purple : "transparent", alignItems: "center", justifyContent: "center" }}>
            <Txt s={fs} w="semi" c={on ? C.white : C.muted}>
              {it.label}
            </Txt>
          </Pressable>
        );
      })}
    </View>
  );
}

/** Dashed 44px action ("+ Add a photo", "+ Add proof", "+ Add answer"). */
export function DashedBtn({ label, onPress }: { label: string; onPress?: () => void }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} style={({ pressed }) => ({ height: 44, borderRadius: 14, borderWidth: 1, borderStyle: "dashed", borderColor: C.line2, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.7 : 1 })}>
      <Txt s={14} w="semi" c={C.text2}>
        {label}
      </Txt>
    </Pressable>
  );
}

/** Single-line field: 50px, radius 14, on card (28 Proof). `dark` = the 44px inset field inside a card (25 Source link). */
export function Field({ dark, style, ...rest }: React.ComponentProps<typeof TextInput> & { dark?: boolean }) {
  const base: TextStyle = dark
    ? { height: 44, borderRadius: 12, backgroundColor: C.night, paddingHorizontal: 12, fontSize: 14 }
    : { height: 50, borderRadius: 14, backgroundColor: C.card, paddingHorizontal: 14, fontSize: 15 };
  return <TextInput placeholderTextColor={C.faint} selectionColor={C.purple} {...rest} style={[base, { color: C.text, fontFamily: F.body, paddingVertical: 0 }, style]} />;
}

/** Multi-line field on card (25 "YES if", 29 "Why is it wrong?"). */
export function Area({ rows = 3, style, ...rest }: React.ComponentProps<typeof TextInput> & { rows?: number }) {
  return (
    <TextInput
      multiline
      textAlignVertical="top"
      placeholderTextColor={C.faint}
      selectionColor={C.purple}
      {...rest}
      style={[{ borderRadius: 16, backgroundColor: C.card, padding: 14, paddingTop: 14, color: C.text, fontFamily: F.body, fontSize: 15, lineHeight: 21, minHeight: rows * 21 + 28 }, style]}
    />
  );
}

/** Scrolling form body with the canvas paddings; children end with a `Spacer` + the 58px button. */
export function FormBody({ children, gap = 18, top = 8 }: { children: React.ReactNode; gap?: number; top?: number }) {
  const bottom = useBottomPad(30);
  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false} contentContainerStyle={{ flexGrow: 1, paddingTop: top, paddingHorizontal: 20, paddingBottom: bottom, gap }}>
        {children}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}
export const Spacer = () => <View style={{ flex: 1, minHeight: 0 }} />;

/** The 58px bottom action of every form screen. */
export function BigBtn(p: React.ComponentProps<typeof Btn>) {
  return <Btn h={58} r={18} fs={17} bold {...p} />;
}

/** Card of label/value rows (21, 29, 30): padding 4×16, rows 14 tall padding, hairlines between. */
export function RowCard({ children, r = 18 }: { children: React.ReactNode; r?: number }) {
  const kids = React.Children.toArray(children);
  return (
    <View style={{ backgroundColor: C.card, borderRadius: r, paddingVertical: 4, paddingHorizontal: 16 }}>
      {kids.map((k, i) => (
        <View key={i} style={i < kids.length - 1 ? hair : null}>
          {k}
        </View>
      ))}
    </View>
  );
}
export function Row({ label, children, pad = 14 }: { label: string; children: React.ReactNode; pad?: number }) {
  return (
    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingVertical: pad, gap: 12 }}>
      <Txt s={15} w="semi">
        {label}
      </Txt>
      {children}
    </View>
  );
}

// ───────────── crew market lookup + money actions ─────────────
/**
 * Resolve / dispute / add-liquidity routes are keyed by marketId, but the API
 * only looks events up by event id. `?eventId` is used when given; otherwise we
 * fall back to the viewer's own markets (the creator opening Resolve).
 */
export function useCrewMarket(marketId: string | undefined, eventIdParam: string | undefined) {
  const me = useMe();
  const mine = useUser(me.data?.id);
  const made: MadeRow | undefined = mine.data?.made.find((m) => m.marketId === marketId);
  const eventId = eventIdParam || made?.eventId;
  const event = useEvent(eventId);
  const data: EventDetail | undefined = event.data;
  const market = data?.markets.find((m) => m.id === marketId) ?? data?.markets[0];
  const title = data ? (data.isMulti && market ? `${data.title} · ${market.title}` : data.title) : made?.title;
  const waitingForId = !eventId && (me.isLoading || mine.isLoading);
  return {
    eventId,
    event: data,
    crew: data?.crewInfo ?? null,
    market,
    made,
    title,
    loading: waitingForId || (!!eventId && event.isLoading),
    /** No way to find the event: the route needs `?eventId=`. */
    missing: !eventId && !waitingForId,
    failed: event.isError,
    refetch: event.refetch,
  };
}

/** Signs on the device when the order asks for it, then reports failures as ApiError. */
export async function settleOrder(order: Order | null | undefined, sign: (b64: string[]) => Promise<string[]>): Promise<Order | null> {
  if (!order) return null;
  let o = order;
  if (o.state === "needs_signature" && o.toSign?.length) {
    const signed = await sign(o.toSign.map((t) => t.base64));
    o = await api.orderSigned(o.id, signed);
  }
  if ((o.state === "failed" || o.state === "refunded") && o.error) throw new ApiError(400, o.error);
  if (o.state === "failed") throw new ApiError(400, { code: "unavailable", message: "That didn't go through. Try again." });
  return o;
}

/** Sends people to Add money when they are short; otherwise returns the line to show. */
export function moneyError(e: unknown): string | null {
  if (e instanceof ApiError && e.code === "insufficient_balance") {
    go("/deposit");
    return null;
  }
  if (e instanceof ApiError && e.code === "region_blocked") return "Not open in your region";
  return e instanceof ApiError ? e.message : "Something went wrong. Try again.";
}
