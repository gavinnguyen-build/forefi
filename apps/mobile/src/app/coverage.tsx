/** 34 Coverage — design/Coverage.dc.html (public: works signed out) */
import React from "react";
import { ScrollView, View } from "react-native";
import type { CoverageView } from "@forefi/shared-types";
import { useAuth } from "@/lib/auth";
import { count, relDay } from "@/lib/format";
import { useCoverage } from "@/lib/queries";
import { Header, Screen, Txt, useBottomPad } from "@/ui/kit";
import { C } from "@/ui/theme";
import { Gradient, RetryLine } from "@/features/money/parts";

const clamp = (n: number) => Math.max(0, Math.min(100, n));

/** "Updated 2 min ago" */
function updated(iso: string): string {
  const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return "Updated just now";
  if (s < 3600) return `Updated ${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `Updated ${Math.floor(s / 3600)} hr ago`;
  return `Updated ${relDay(iso)}`;
}

function CoverageRow({ row }: { row: CoverageView["rows"][number] }) {
  const has = row.pct != null;
  // No percentage: a live count ("1,284 live") fills the bar in purple as drawn; anything else ("Coming soon") leaves the track empty.
  const fill = has ? clamp(row.pct!) : /\d/.test(row.note ?? "") ? 100 : 0;
  return (
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
        <Txt s={15} w="semi" numberOfLines={1} style={{ flexShrink: 1 }}>
          {row.label}
        </Txt>
        <Txt s={15}>{has ? `${Math.round(row.pct!)}%` : (row.note ?? "")}</Txt>
      </View>
      <View style={{ height: 6, borderRadius: 3, backgroundColor: C.cardHi }}>
        <View style={{ width: `${fill}%`, height: 6, borderRadius: 3, backgroundColor: has ? C.yes : C.purple }} />
      </View>
    </View>
  );
}

export default function Coverage() {
  const auth = useAuth();
  const coverage = useCoverage();
  const bottom = useBottomPad(30);
  const data = coverage.data;

  return (
    <Screen>
      <Header title="Coverage" fallback={auth.authenticated ? "/settings" : "/sign-in"} />
      <ScrollView contentContainerStyle={{ paddingTop: 8, paddingHorizontal: 20, paddingBottom: bottom, gap: 18 }}>
        {data ? (
          <>
            <View style={{ backgroundColor: C.card, borderRadius: 20, padding: 18, gap: 10 }}>
              <Txt s={14} c={C.muted}>
                Markets you can trade here
              </Txt>
              <Txt w="display" s={52} lh={1}>
                {Math.round(data.pct)}%
              </Txt>
              <View style={{ height: 10, borderRadius: 5, backgroundColor: C.cardHi }}>
                <Gradient w={`${clamp(data.pct)}%`} h={10} r={5} />
              </View>
              <Txt s={13} c={C.muted}>
                {count(data.indexed)} of {count(data.total)} live markets
              </Txt>
            </View>
            <View style={{ gap: 14 }}>
              {data.rows.map((row) => (
                <CoverageRow key={row.label} row={row} />
              ))}
            </View>
            <Txt s={13} c={C.muted} center>
              {updated(data.updatedAt)}
            </Txt>
          </>
        ) : coverage.isError ? (
          <RetryLine text="Couldn't load coverage." onRetry={() => void coverage.refetch()} />
        ) : (
          <View accessibilityElementsHidden style={{ gap: 18 }}>
            <View style={{ height: 150, borderRadius: 20, backgroundColor: C.card }} />
            {[0, 1, 2, 3].map((i) => (
              <View key={i} style={{ gap: 8 }}>
                <View style={{ width: "40%", height: 12, borderRadius: 6, backgroundColor: C.cardHi }} />
                <View style={{ height: 6, borderRadius: 3, backgroundColor: C.line }} />
              </View>
            ))}
          </View>
        )}
      </ScrollView>
    </Screen>
  );
}
