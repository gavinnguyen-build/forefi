/** 31 Wallet — design/Wallet.dc.html */
import React from "react";
import { Pressable, RefreshControl, ScrollView, View } from "react-native";
import { router } from "expo-router";
import type { WalletHistoryRow } from "@forefi/shared-types";
import { relDay, usd } from "@/lib/format";
import { useWallet } from "@/lib/queries";
import { Btn, Header, Screen, Txt, useBottomPad } from "@/ui/kit";
import { C } from "@/ui/theme";
import { RetryLine } from "@/features/money/parts";
import { activityTitle } from "@/features/social/parts";
import { openExternal } from "@/lib/links";
import { Icon } from "@/ui/icons";

/** The wallet shows the latest rows; the rest is one tap away ("See all activity"). */
const HISTORY_ROWS = 8;

/** "Won · BTC above $120k", "Added · Apple Pay", "Creator fees", "Withdrew to wallet" (the API sends the name only). */
function historyTitle(row: WalletHistoryRow): string {
  if (row.kind === "fees") return "Creator fees";
  // Demo mode: the API marks a simulated withdrawal "… · Demo"; keep that label visible.
  if (row.kind === "withdrew") return row.title.endsWith(" · Demo") ? "Withdrew to wallet · Demo" : "Withdrew to wallet";
  return activityTitle(row);
}

function HistoryRow({ row, last }: { row: WalletHistoryRow; last: boolean }) {
  const amount = row.amount == null ? null : BigInt(row.amount);
  return (
    <View style={[{ flexDirection: "row", justifyContent: "space-between", gap: 12, paddingVertical: 13 }, last ? null : { borderBottomWidth: 1, borderBottomColor: C.line }]}>
      <View style={{ flex: 1, gap: 3 }}>
        <Txt s={15} w="semi" numberOfLines={1}>
          {historyTitle(row)}
        </Txt>
        <Txt s={13} c={C.muted}>
          {relDay(row.at)}
        </Txt>
      </View>
      {amount == null ? null : (
        <Txt s={16} w="semi" c={amount > 0n ? C.yes : C.text}>
          {usd(amount, { sign: true })}
        </Txt>
      )}
    </View>
  );
}

function HistorySkeleton() {
  return (
    <View accessibilityElementsHidden>
      {[0, 1, 2, 3].map((i) => (
        <View key={i} style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingVertical: 13 }}>
          <View style={{ gap: 8, flex: 1 }}>
            <View style={{ width: "55%", height: 12, borderRadius: 6, backgroundColor: C.cardHi }} />
            <View style={{ width: "22%", height: 10, borderRadius: 5, backgroundColor: C.line }} />
          </View>
          <View style={{ width: 64, height: 14, borderRadius: 7, backgroundColor: C.cardHi }} />
        </View>
      ))}
    </View>
  );
}

export default function Wallet() {
  const wallet = useWallet();
  const bottom = useBottomPad(30);
  const data = wallet.data;
  const progress = data?.balance.inProgress;

  return (
    <Screen>
      <Header title="Wallet" fallback="/" />
      <ScrollView
        contentContainerStyle={{ paddingTop: 8, paddingHorizontal: 20, paddingBottom: bottom, gap: 18 }}
        refreshControl={<RefreshControl refreshing={wallet.isRefetching && !wallet.isLoading} onRefresh={() => void wallet.refetch()} tintColor={C.muted} />}
      >
        <View style={{ alignItems: "center", paddingTop: 18, paddingBottom: 4, gap: 6 }}>
          <Txt s={14} c={C.muted}>
            Balance
          </Txt>
          {data ? (
            <>
              <Txt w="display" s={52} lh={1}>
                {usd(data.balance.available)}
              </Txt>
              <Txt s={14} c={C.text2}>
                + {usd(data.balance.inBets)} in open bets
              </Txt>
            </>
          ) : (
            <View accessibilityElementsHidden style={{ alignItems: "center", gap: 6 }}>
              <View style={{ width: 200, height: 52, borderRadius: 14, backgroundColor: C.cardHi }} />
              <View style={{ width: 140, height: 14, borderRadius: 7, backgroundColor: C.line, marginVertical: 2 }} />
            </View>
          )}
        </View>
        <View style={{ flexDirection: "row", gap: 10 }}>
          <Btn label="Add money" h={52} r={16} fs={16} style={{ flex: 1 }} onPress={() => router.push("/deposit" as never)} />
          <Btn label="Withdraw" kind="muted" h={52} r={16} fs={16} style={{ flex: 1 }} onPress={() => router.push("/withdraw" as never)} />
        </View>
        {progress && progress.count > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${progress.count} ${progress.count === 1 ? "order" : "orders"} in progress, ${usd(progress.amount)}`}
            disabled={!progress.orderId}
            onPress={() => router.push(`/order/${progress.orderId}` as never)}
            style={({ pressed }) => ({ backgroundColor: C.card, borderRadius: 16, paddingVertical: 14, paddingHorizontal: 16, flexDirection: "row", alignItems: "center", gap: 12, opacity: pressed ? 0.8 : 1 })}
          >
            <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: C.purpleText }} />
            <Txt s={14} w="semi" style={{ flex: 1 }}>
              {progress.count} {progress.count === 1 ? "order" : "orders"} in progress
            </Txt>
            <Txt s={14} c={C.text2}>
              {usd(progress.amount)}
            </Txt>
          </Pressable>
        ) : null}
        <Txt s={16} w="semi" style={{ paddingTop: 4 }} accessibilityRole="header">
          History
        </Txt>
        {wallet.isLoading ? (
          <HistorySkeleton />
        ) : wallet.isError && !data ? (
          <RetryLine text="Couldn't load your wallet." onRetry={() => void wallet.refetch()} />
        ) : data && data.history.length > 0 ? (
          <View>
            {data.history.slice(0, HISTORY_ROWS).map((row, i, rows) => (
              <HistoryRow key={row.id} row={row} last={i === rows.length - 1} />
            ))}
            {data.explorerUrl ? (
              <Pressable
                accessibilityRole="link"
                accessibilityLabel="See all activity"
                onPress={() => void openExternal(data.explorerUrl)}
                style={({ pressed }) => ({ marginTop: 8, minHeight: 48, borderRadius: 14, backgroundColor: C.card, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, opacity: pressed ? 0.8 : 1 })}
              >
                <Txt s={15} w="semi" c={C.purpleText}>
                  See all activity
                </Txt>
                <Icon name="chevron" size={16} color={C.purpleText} />
              </Pressable>
            ) : null}
          </View>
        ) : (
          <Txt s={14} c={C.muted}>
            Nothing here yet.
          </Txt>
        )}
      </ScrollView>
    </Screen>
  );
}
