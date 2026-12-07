/** 33 Settings — design/Settings.dc.html */
import React from "react";
import { FlatList, Modal, Pressable, ScrollView, View } from "react-native";
import { router } from "expo-router";
import * as Clipboard from "expo-clipboard";
import { useQuery } from "@tanstack/react-query";
import type { AdvancedInfo, Me } from "@forefi/shared-types";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dayTime, usd } from "@/lib/format";
import { openExternal } from "@/lib/links";
import { K, queryClient, useMe, useSetMe } from "@/lib/queries";
import { Header, Screen, Txt, useBottomPad } from "@/ui/kit";
import { Icon } from "@/ui/icons";
import { haptic } from "@/ui/trade";
import { C } from "@/ui/theme";
import { COUNTRIES, countryName } from "@/features/money/countries";
import { RetryLine, errText } from "@/features/money/parts";
import { txRows } from "@/features/money/txRows";
import { DEFAULT_PER_BET, DEFAULT_PER_DAY, PER_BET, PER_DAY, cycleBet, cycleDay, dollarsToMicros, presetFrom } from "@/features/start/limits";

const SLIPPAGE = [100, 200, 500] as const;
const NOTIFY: Me["notifications"][] = ["all", "important", "off"];
const NOTIFY_LABEL: Record<Me["notifications"], string> = { all: "All", important: "Important", off: "Off" };
const SIGNER_ID = process.env.EXPO_PUBLIC_PRIVY_SIGNER_ID ?? "";

/** The switch as drawn on 33: green track, dark 24px knob. */
function Switch({ value, onChange, label, disabled }: { value: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: value, disabled: !!disabled }}
      disabled={disabled}
      onPress={() => onChange(!value)}
      hitSlop={7}
      style={{ width: 50, height: 30, borderRadius: 15, backgroundColor: value ? C.yes : C.line2, padding: 3, alignItems: value ? "flex-end" : "flex-start", justifyContent: "center", opacity: disabled ? 0.6 : 1 }}
    >
      <View style={{ width: 24, height: 24, borderRadius: 12, backgroundColor: C.night }} />
    </Pressable>
  );
}

function Section({ title, first, children }: { title: string; first?: boolean; children: React.ReactNode }) {
  return (
    <>
      <Txt s={13} w="semi" c={C.muted} accessibilityRole="header" style={{ paddingTop: first ? 6 : 10, paddingHorizontal: 4 }}>
        {title}
      </Txt>
      <View style={{ backgroundColor: C.card, borderRadius: 18, paddingHorizontal: 16 }}>{children}</View>
    </>
  );
}

function Row({ label, value, chevron, bold, last, right, onPress }: { label: string; value?: string; chevron?: boolean; bold?: boolean; last?: boolean; right?: React.ReactNode; onPress?: () => void }) {
  const body = (
    <>
      <Txt s={15} w={bold ? "semi" : "body"}>
        {label}
      </Txt>
      {right ?? (chevron ? <Icon name="chevron" size={16} color={C.muted} /> : <Txt s={15} c={C.text2}>{value}</Txt>)}
    </>
  );
  const style = [{ flexDirection: "row" as const, justifyContent: "space-between" as const, alignItems: "center" as const, paddingVertical: 11 }, last ? null : { borderBottomWidth: 1, borderBottomColor: C.line }];
  if (!onPress) return <View style={style}>{body}</View>;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={value ? `${label}, ${value}` : label} onPress={onPress} hitSlop={{ top: 2, bottom: 2 }} style={({ pressed }) => [...style, { opacity: pressed ? 0.7 : 1 }]}>
      {body}
    </Pressable>
  );
}

function RegionPicker({ visible, current, onPick, onClose }: { visible: boolean; current: string | null; onPick: (code: string) => void; onClose: () => void }) {
  const bottom = useBottomPad(30);
  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <Screen>
        <Header title="Region" close onBack={onClose} />
        <FlatList
          data={COUNTRIES}
          keyExtractor={(c) => c.code}
          contentContainerStyle={{ paddingTop: 8, paddingHorizontal: 20, paddingBottom: bottom }}
          renderItem={({ item, index }) => {
            const on = item.code === current;
            return (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={item.name}
                accessibilityState={{ selected: on }}
                onPress={() => onPick(item.code)}
                style={({ pressed }) => [{ minHeight: 46, flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 13, opacity: pressed ? 0.7 : 1 }, index === COUNTRIES.length - 1 ? null : { borderBottomWidth: 1, borderBottomColor: C.line }]}
              >
                <Txt s={15} w={on ? "semi" : "body"}>
                  {item.name}
                </Txt>
                {on ? <Icon name="check" size={18} color={C.yes} /> : null}
              </Pressable>
            );
          }}
        />
      </Screen>
    </Modal>
  );
}

export default function Settings() {
  const auth = useAuth();
  const meQ = useMe();
  const setMe = useSetMe();
  const bottom = useBottomPad(30);
  const me = meQ.data;

  const advanced = useQuery({ queryKey: K.advanced, queryFn: api.advanced, enabled: auth.authenticated });
  const [showTxs, setShowTxs] = React.useState(false);
  const [showAddress, setShowAddress] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const [regionOpen, setRegionOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  /** Limits chosen while 1-tap is off; used the next time it is turned on. */
  const [draft, setDraft] = React.useState<{ bet: number; day: number } | null>(null);
  const limits = draft ?? {
    bet: me?.oneTap.enabled ? presetFrom(me.oneTap.perTrade, PER_BET, DEFAULT_PER_BET) : DEFAULT_PER_BET,
    day: me?.oneTap.enabled ? presetFrom(me.oneTap.perDay, PER_DAY, DEFAULT_PER_DAY) : DEFAULT_PER_DAY,
  };

  React.useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);

  /** Runs one change at a time and shows a short line when it fails. */
  const run = async (fn: () => Promise<void>, failLine: string, raw?: boolean) => {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(raw && e instanceof Error && e.message ? e.message : errText(e, failLine));
    } finally {
      setBusy(false);
    }
  };

  /** Shows the change at once, then keeps what the server says (or puts it back). */
  const patch = (optimistic: Partial<Me>, body: Parameters<typeof api.patchMe>[0]) => {
    if (!me || busy) return;
    const before = me;
    setMe({ ...me, ...optimistic });
    void run(async () => {
      try {
        setMe(await api.patchMe(body));
      } catch (e) {
        setMe(before);
        throw e;
      }
    }, "Couldn't save that. Try again.");
  };

  const grant = (l: { bet: number; day: number }) =>
    run(async () => {
      const { signerId } = await auth.grantOneTap();
      setMe(await api.grantOneTap({ signerId, perTrade: dollarsToMicros(l.bet), perDay: dollarsToMicros(l.day) }));
      setDraft(null);
    }, "Couldn't turn on 1-tap. Try again.");

  const revoke = () =>
    run(async () => {
      // Server first, so nothing can be placed for the person even if the device step fails.
      setMe(await api.revokeOneTap());
      await auth.revokeOneTap();
    }, "Couldn't turn off 1-tap. Try again.");

  const changeLimits = (l: { bet: number; day: number }) => {
    if (!me) return;
    if (!me.oneTap.enabled) return setDraft(l);
    const signerId = advanced.data?.oneTapSignerId || SIGNER_ID;
    if (!signerId) return setError("Couldn't save that. Try again.");
    setDraft(l);
    void run(async () => {
      try {
        setMe(await api.grantOneTap({ signerId, perTrade: dollarsToMicros(l.bet), perDay: dollarsToMicros(l.day) }));
      } finally {
        setDraft(null);
      }
    }, "Couldn't save that. Try again.");
  };

  const copyAddress = async () => {
    const a = advanced.data?.address ?? auth.walletAddress;
    if (!a) return;
    await Clipboard.setStringAsync(a);
    haptic("success");
    setCopied(true);
  };

  const logout = () =>
    run(async () => {
      await auth.logout();
      queryClient.clear();
    }, "Couldn't log out. Try again.");

  const address = advanced.data?.address ?? auth.walletAddress;

  return (
    <Screen>
      <Header title="Settings" fallback="/me" />
      <ScrollView contentContainerStyle={{ flexGrow: 1, paddingTop: 8, paddingHorizontal: 20, paddingBottom: bottom, gap: 10 }}>
        {error ? (
          <Txt s={13} c={C.noText} accessibilityLiveRegion="polite" style={{ paddingHorizontal: 4 }}>
            {error}
          </Txt>
        ) : null}
        {!me ? (
          meQ.isError ? (
            <RetryLine text="Couldn't load your settings." onRetry={() => void meQ.refetch()} />
          ) : (
            <View accessibilityElementsHidden style={{ gap: 10, paddingTop: 6 }}>
              {[164, 123, 123].map((h, i) => (
                <View key={i} style={{ height: h, borderRadius: 18, backgroundColor: C.card }} />
              ))}
            </View>
          )
        ) : (
          <>
            <Section title="Trading" first>
              {me.oneTap.available ? (
                <>
                  <Row label="1-tap trading" bold right={<Switch label="1-tap trading" value={me.oneTap.enabled} disabled={busy} onChange={(on) => void (on ? grant(limits) : revoke())} />} />
                  <Row label="Max per bet" value={usd(dollarsToMicros(limits.bet), { dp: 0 })} onPress={() => changeLimits(cycleBet(limits.bet, limits.day))} />
                  <Row label="Max per day" value={usd(dollarsToMicros(limits.day), { dp: 0 })} onPress={() => changeLimits(cycleDay(limits.bet, limits.day))} />
                </>
              ) : (
                // Not offered yet: every trade is confirmed on this phone. Same "Coming soon" as the bank row on 32.
                <Row
                  label="1-tap trading"
                  bold
                  right={
                    <Txt s={13} c={C.muted}>
                      Coming soon
                    </Txt>
                  }
                />
              )}
              <Row
                label="Price protection"
                value={`${me.slippageBps / 100}%`}
                last
                onPress={() => {
                  const bps = SLIPPAGE[(SLIPPAGE.indexOf(me.slippageBps as (typeof SLIPPAGE)[number]) + 1) % SLIPPAGE.length]!;
                  patch({ slippageBps: bps }, { slippageBps: bps });
                }}
              />
            </Section>
            <Section title="Profile">
              <Row label="Show my positions" right={<Switch label="Show my positions" value={me.positionsPublic} disabled={busy} onChange={(v) => patch({ positionsPublic: v }, { positionsPublic: v })} />} />
              <Row
                label="Notifications"
                value={NOTIFY_LABEL[me.notifications]}
                onPress={() => {
                  const n = NOTIFY[(NOTIFY.indexOf(me.notifications) + 1) % NOTIFY.length]!;
                  patch({ notifications: n }, { notifications: n });
                }}
              />
              <Row label="Region" value={countryName(me.region) ?? "Not set"} last onPress={() => setRegionOpen(true)} />
            </Section>
            <Section title="Advanced">
              <Row label="Wallet addresses" chevron onPress={() => setShowAddress((v) => !v)} />
              {showAddress ? (
                <View style={{ paddingVertical: 11, borderBottomWidth: 1, borderBottomColor: C.line, flexDirection: "row", alignItems: "center", gap: 10 }}>
                  <Txt s={13} c={C.text2} selectable style={{ flex: 1 }}>
                    {address ?? (advanced.isError ? "Couldn't load. Try again." : "Loading…")}
                  </Txt>
                  {address ? (
                    <Pressable accessibilityRole="button" accessibilityLabel="Copy address" onPress={() => void copyAddress()} hitSlop={4} style={({ pressed }) => ({ height: 36, minWidth: 44, paddingHorizontal: 12, borderRadius: 12, backgroundColor: C.cardHi, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.8 : 1 })}>
                      <Txt s={14} w="semi">
                        {copied ? "Copied" : "Copy"}
                      </Txt>
                    </Pressable>
                  ) : advanced.isError ? (
                    <Pressable accessibilityRole="button" accessibilityLabel="Try again" onPress={() => void advanced.refetch()} hitSlop={8} style={{ height: 36, minWidth: 44, alignItems: "center", justifyContent: "center" }}>
                      <Txt s={14} w="semi" c={C.purpleText}>
                        Retry
                      </Txt>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}
              <Row label="Transactions" chevron onPress={() => setShowTxs((v) => !v)} />
              {showTxs ? <TxList orders={advanced.data?.orders ?? []} loading={advanced.isLoading} /> : null}
              <Row label="Export keys" chevron onPress={() => void run(() => auth.exportWallet(), "Couldn't open that. Try again.", true)} />
              <Row label="Coverage" chevron last onPress={() => router.push("/coverage" as never)} />
            </Section>
          </>
        )}
        <View style={{ flex: 1 }} />
        {me && !me.oneTap.available ? null : (
          <Pressable accessibilityRole="button" accessibilityLabel="Turn off 1-tap everywhere" disabled={busy || !me} onPress={() => void revoke()} style={({ pressed }) => ({ height: 50, borderRadius: 16, backgroundColor: C.card, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.8 : 1 })}>
            <Txt s={15} w="semi" c={C.noText}>
              Turn off 1-tap everywhere
            </Txt>
          </Pressable>
        )}
        <Pressable accessibilityRole="button" accessibilityLabel="Log out" disabled={busy} onPress={() => void logout()} style={({ pressed }) => ({ height: 44, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.7 : 1 })}>
          <Txt s={15} w="med" c={C.muted}>
            Log out
          </Txt>
        </Pressable>
      </ScrollView>
      <RegionPicker
        visible={regionOpen}
        current={me?.region ? me.region.toUpperCase() : null}
        onClose={() => setRegionOpen(false)}
        onPick={(code) => {
          setRegionOpen(false);
          patch({ region: code }, { region: code });
        }}
      />
    </Screen>
  );
}

/** Settings → Advanced → Transactions: action · amount · time; a tap opens that transaction on Solana Explorer. */
function TxList({ orders, loading }: { orders: AdvancedInfo["orders"]; loading: boolean }) {
  const rows = txRows(orders);
  if (loading) return <Txt s={14} c={C.text2} style={{ paddingVertical: 11 }}>Loading…</Txt>;
  if (!rows.length) return <Txt s={14} c={C.text2} style={{ paddingVertical: 11 }}>No transactions yet.</Txt>;
  return (
    <View style={{ borderBottomWidth: 1, borderBottomColor: C.line }}>
      {rows.slice(0, 30).map((r, i, all) => (
        <Pressable
          key={r.key}
          accessibilityRole={r.url ? "link" : "text"}
          accessibilityLabel={[r.action, r.usd ? usd(r.usd) : null, r.at ? dayTime(r.at) : null, r.title, r.demo ? "Demo trade" : null].filter(Boolean).join(", ")}
          disabled={!r.url}
          onPress={() => void openExternal(r.url)}
          style={({ pressed }) => [{ minHeight: 56, paddingVertical: 10, flexDirection: "row", alignItems: "center", gap: 10, opacity: pressed ? 0.7 : 1 }, i < all.length - 1 ? { borderBottomWidth: 1, borderBottomColor: C.line } : null]}
        >
          <View style={{ flex: 1, gap: 3 }}>
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
              <Txt s={15} w="semi" numberOfLines={1} style={{ flexShrink: 1 }}>
                {r.action}
              </Txt>
              {r.usd ? (
                <Txt s={15} w="semi" c={C.text2}>
                  {usd(r.usd)}
                </Txt>
              ) : null}
            </View>
            <Txt s={13} c={C.muted} numberOfLines={1}>
              {[r.at ? dayTime(r.at) : null, r.title].filter(Boolean).join(" · ")}
            </Txt>
          </View>
          {r.demo ? (
            <View style={{ paddingVertical: 4, paddingHorizontal: 8, borderRadius: 8, backgroundColor: C.cardHi }}>
              <Txt s={12} w="semi" c={C.muted}>
                Demo trade
              </Txt>
            </View>
          ) : r.url ? (
            <Icon name="chevron" size={16} color={C.muted} />
          ) : null}
        </Pressable>
      ))}
    </View>
  );
}
