/** 21 Auto-copy. */
import React from "react";
import { Pressable, TextInput, View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { useQueryClient } from "@tanstack/react-query";
import type { CopyRule } from "@forefi/shared-types";
import { api, ApiError } from "@/lib/api";
import { K, useMe, useUser } from "@/lib/queries";
import { fromMicros, toMicros, usd, usdCompact } from "@/lib/format";
import { C, F } from "@/ui/theme";
import { Avatar, Chip, Header, Screen, SkeletonCard, Txt, goBack } from "@/ui/kit";
import { BigBtn, FormBody, Label, Oops, Row, RowCard, Spacer, go, pnlColor } from "@/features/social/parts";

const PER_TRADE: { key: CopyRule["perTrade"]; label: string }[] = [
  { key: "5000000", label: "$5" },
  { key: "10000000", label: "$10" },
  { key: "25000000", label: "$25" },
  { key: "same_pct", label: "Same %" },
];

/** Fredoka 20 value that turns into a numeric entry in place when tapped. */
function MoneyValue({ value, onChange, label }: { value: string; onChange: (micros: string) => void; label: string }) {
  const [editing, setEditing] = React.useState(false);
  const [text, setText] = React.useState("");
  const commit = () => {
    const clean = text.replace(/[^\d]/g, "").slice(0, 6);
    if (clean && BigInt(clean) > 0n) onChange(toMicros(clean));
    setEditing(false);
  };
  if (!editing)
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${label} ${usd(value, { dp: 0 })}. Change`}
        hitSlop={12}
        onPress={() => {
          setText(fromMicros(value).split(".")[0] ?? "");
          setEditing(true);
        }}
      >
        <Txt w="display" s={20}>
          {usd(value, { dp: 0 })}
        </Txt>
      </Pressable>
    );
  return (
    <View style={{ flexDirection: "row", alignItems: "center" }}>
      <Txt w="display" s={20}>
        $
      </Txt>
      <TextInput
        autoFocus
        value={text}
        onChangeText={(t) => setText(t.replace(/[^\d]/g, "").slice(0, 6))}
        onBlur={commit}
        onSubmitEditing={commit}
        keyboardType="number-pad"
        returnKeyType="done"
        selectTextOnFocus
        accessibilityLabel={label}
        selectionColor={C.purple}
        style={{ minWidth: 44, padding: 0, color: C.text, fontFamily: F.display, fontSize: 20, textAlign: "right" }}
      />
    </View>
  );
}

export default function AutoCopy() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const qc = useQueryClient();
  const me = useMe();
  const q = useUser(id);
  const p = q.data;
  const rule = p?.autoCopy ?? null;
  const active = !!rule?.active;

  const [perTrade, setPerTrade] = React.useState<CopyRule["perTrade"]>("10000000");
  const [perDay, setPerDay] = React.useState("100000000");
  const [stopLoss, setStopLoss] = React.useState("50000000");
  const [copySells, setCopySells] = React.useState(true);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // Show the saved rule when there is one.
  const seeded = React.useRef(false);
  React.useEffect(() => {
    if (!rule || seeded.current) return;
    seeded.current = true;
    setPerTrade(rule.perTrade);
    setPerDay(rule.perDay);
    setStopLoss(rule.stopLoss);
    setCopySells(rule.copySells);
  }, [rule]);

  const submit = async () => {
    if (!p) return;
    if (!active && !me.data?.oneTap.enabled) {
      go("/onboarding/one-tap?from=autocopy");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (active) await api.deleteCopyRule(p.id);
      else await api.setCopyRule(p.id, { targetId: p.id, perTrade, perDay, stopLoss, copySells, active: true });
      await Promise.all([qc.invalidateQueries({ queryKey: K.user(id) }), qc.invalidateQueries({ queryKey: K.user(p.id) }), me.data ? qc.invalidateQueries({ queryKey: K.user(me.data.id) }) : null]);
      goBack(`/user/${p.id}`);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <Header title="Auto-copy" />
      <FormBody>
        {q.isLoading ? (
          <SkeletonCard />
        ) : q.isError || !p ? (
          <Oops onRetry={() => void q.refetch()} />
        ) : (
          <>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 14, paddingVertical: 8 }}>
              <Avatar user={p} size={56} fs={22} />
              <View style={{ flex: 1, gap: 4 }}>
                <Txt w="display" s={22} numberOfLines={1}>{`Copy ${p.handle}`}</Txt>
                <Txt s={14} w="semi" c={pnlColor(p.pnl30d)}>{`${usdCompact(p.pnl30d, true)} this month`}</Txt>
              </View>
            </View>

            <View style={{ gap: 10 }}>
              <Label>Per trade</Label>
              <View style={{ flexDirection: "row", gap: 8 }}>
                {PER_TRADE.map((o) => (
                  <Chip key={o.key} label={o.label} h={44} fs={16} selected={perTrade === o.key} onPress={() => setPerTrade(o.key)} />
                ))}
              </View>
            </View>

            <RowCard r={20}>
              <Row label="Max per day">
                <MoneyValue label="Max per day" value={perDay} onChange={setPerDay} />
              </Row>
              <Row label="Stop if I'm down">
                <MoneyValue label="Stop if I'm down" value={stopLoss} onChange={setStopLoss} />
              </Row>
              <Row label="Copy sells too">
                <Pressable accessibilityRole="switch" accessibilityLabel="Copy sells too" accessibilityState={{ checked: copySells }} hitSlop={8} onPress={() => setCopySells(!copySells)} style={{ width: 50, height: 30, borderRadius: 15, backgroundColor: copySells ? C.yes : C.line2, padding: 3, flexDirection: "row", alignItems: "center", justifyContent: copySells ? "flex-end" : "flex-start" }}>
                  <View style={{ width: 24, height: 24, borderRadius: 12, backgroundColor: C.night }} />
                </Pressable>
              </Row>
            </RowCard>

            <Txt s={14} c={C.text2} center>{`You copy at the live price. It can differ from ${p.handle}'s.`}</Txt>
            {error ? (
              <Txt s={14} c={C.noText} center>
                {error}
              </Txt>
            ) : null}
            <Spacer />
            <BigBtn label={active ? "Stop copying" : "Start copying"} kind={active ? "muted" : "purple"} loading={busy} onPress={() => void submit()} />
          </>
        )}
      </FormBody>
    </Screen>
  );
}
