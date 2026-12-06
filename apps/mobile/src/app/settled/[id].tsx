/** 16 You won / 17 You lost. Route: /settled/<id> */
import React from "react";
import { ScrollView, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useQueryClient } from "@tanstack/react-query";
import { C, sideText } from "@/ui/theme";
import { Btn, Fi, Header, Screen, Txt, useBottomPad } from "@/ui/kit";
import { api } from "@/lib/api";
import { K, refreshMoney, useSettlement } from "@/lib/queries";
import { pct, shares, usd } from "@/lib/format";
import { leaveTo, rowTitle, sideLabel } from "@/features/trade/flow";

export default function Settled() {
  const { id: raw } = useLocalSearchParams<{ id: string }>();
  const id = Array.isArray(raw) ? raw[0] : raw;
  const q = useSettlement(id);
  const qc = useQueryClient();
  const bottom = useBottomPad(30);
  const row = q.data;

  const unseen = !!row && !row.seen;
  React.useEffect(() => {
    if (!id || !unseen) return;
    api.settlementSeen(id).then(
      () => {
        qc.setQueryData(K.settlement(id), (old: typeof row) => (old ? { ...old, seen: true } : old));
        refreshMoney(qc);
      },
      () => {},
    );
  }, [id, unseen, qc]);

  const settledLine = row ? (
    <Txt s={15} c={C.text2} center>
      {rowTitle(row)} · settled{" "}
      <Txt s={15} w="bold" c={sideText(row.result)}>
        {sideLabel(row.result)}
      </Txt>
    </Txt>
  ) : null;

  return (
    <Screen>
      <Header title="Settled" fallback="/portfolio" />
      <ScrollView contentContainerStyle={{ flexGrow: 1, paddingHorizontal: 24, paddingBottom: bottom, alignItems: "center", gap: 16 }} showsVerticalScrollIndicator={false}>
        {!row ? (
          q.isError ? (
            <>
              <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 14 }}>
                <Fi w={170} />
                <Txt s={15} c={C.text2} center>
                  Can't load this one right now.
                </Txt>
              </View>
              <Btn label="Try again" kind="purple" h={58} bold onPress={() => void q.refetch()} style={{ alignSelf: "stretch" }} />
              <Btn label="Back to portfolio" kind="muted" h={52} fs={16} onPress={() => leaveTo("/portfolio")} style={{ alignSelf: "stretch" }} />
            </>
          ) : (
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 14 }}>
              <View style={{ width: 200, height: 159, borderRadius: 24, backgroundColor: C.card }} />
              <View style={{ width: 200, height: 30, borderRadius: 10, backgroundColor: C.cardHi }} />
              <View style={{ width: 240, height: 14, borderRadius: 7, backgroundColor: C.line }} />
              <View style={{ width: 160, height: 56, borderRadius: 14, backgroundColor: C.cardHi }} />
            </View>
          )
        ) : row.won ? (
          <>
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 14 }}>
              <Fi w={200} />
              <Txt w="display" s={34} center>
                You called it!
              </Txt>
              {settledLine}
              <Txt w="display" s={60} lh={1} c={C.yes} numberOfLines={1} adjustsFontSizeToFit>
                {usd(row.pnl, { sign: true, trimZero: true })}
              </Txt>
              <View style={{ flexDirection: "row", gap: 24 }}>
                {(
                  [
                    ["Paid", usd(row.paid, { trimZero: true })],
                    ["Got", usd(row.got, { trimZero: true })],
                    ["ROI", pct(row.roiPct)],
                  ] as const
                ).map(([k, v]) => (
                  <Txt key={k} s={14} c={C.muted}>
                    {k}{" "}
                    <Txt s={14} w="semi">
                      {v}
                    </Txt>
                  </Txt>
                ))}
              </View>
            </View>
            <Btn label={`Done · ${usd(row.got, { trimZero: true })} added to balance`} kind="yes" h={58} bold onPress={() => router.replace("/wallet" as never)} style={{ alignSelf: "stretch" }} />
            <Btn label="Share the win" kind="muted" h={52} fs={16} onPress={() => router.push(`/share?settlementId=${row.id}` as never)} style={{ alignSelf: "stretch" }} />
          </>
        ) : (
          <>
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 14 }}>
              <View style={{ opacity: 0.55 }}>
                <Fi w={170} />
              </View>
              <Txt w="display" s={34} center>
                Not this time
              </Txt>
              {settledLine}
              <Txt w="display" s={56} lh={1} c={C.noText} numberOfLines={1} adjustsFontSizeToFit>
                {usd(row.pnl, { trimZero: true })}
              </Txt>
              <Txt s={14} c={C.muted}>
                You held{" "}
                <Txt s={14} w="semi">
                  {shares(row.shares)} {sideLabel(row.outcome)}
                </Txt>
              </Txt>
            </View>
            <Btn label="Find the next one" kind="purple" h={58} bold onPress={() => leaveTo("/explore")} style={{ alignSelf: "stretch" }} />
            <Btn label="Back to portfolio" kind="muted" h={52} fs={16} onPress={() => leaveTo("/portfolio")} style={{ alignSelf: "stretch" }} />
          </>
        )}
      </ScrollView>
    </Screen>
  );
}
