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

/** "Updated 2 min ago" */
function updated(iso: string): string {
  const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return "Updated just now";
  if (s < 3600) return `Updated ${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `Updated ${Math.floor(s / 3600)} hr ago`;
  return `Updated ${relDay(iso)}`;
}

type Source = CoverageView["sources"][number];

/**
 * One source as a count row, in the style of the canvas "Crew markets · 1,284 live" row: purple fill.
 * The bar compares sources with each other (largest = full), never with an outside catalogue.
 */
function SourceRow({ row, max }: { row: Source; max: number }) {
  const fill = row.markets > 0 && max > 0 ? Math.max(2, Math.round((row.markets / max) * 100)) : 0;
  return (
    <View style={{ gap: 6 }} accessible accessibilityLabel={`${row.label}, ${row.markets > 0 ? `${count(row.markets)} live` : (row.note ?? "0 live")}`}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
        <Txt s={15} w="semi" numberOfLines={1} style={{ flexShrink: 1 }}>
          {row.label}
        </Txt>
        <Txt s={15}>{row.markets > 0 || !row.note ? `${count(row.markets)} live` : row.note}</Txt>
      </View>
      <View style={{ height: 6, borderRadius: 3, backgroundColor: C.cardHi }}>
        <View style={{ width: `${fill}%`, height: 6, borderRadius: 3, backgroundColor: C.purple }} />
      </View>
    </View>
  );
}

export default function Coverage() {
  const auth = useAuth();
  const coverage = useCoverage();
  const bottom = useBottomPad(30);
  const data = coverage.data;
  const live = data?.sources.filter((x) => x.markets > 0) ?? [];
  const max = live.reduce((m, x) => Math.max(m, x.markets), 0);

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
              <Txt w="display" s={52} lh={1} numberOfLines={1} adjustsFontSizeToFit>
                {count(data.total)}
              </Txt>
              <View style={{ height: 10, borderRadius: 5, backgroundColor: C.cardHi }}>
                {data.total > 0 ? <Gradient w="100%" h={10} r={5} /> : null}
              </View>
              <Txt s={13} c={C.muted}>
                {live.length ? live.map((x) => x.label).join(" · ") : "Nothing live yet"}
              </Txt>
            </View>
            <View style={{ gap: 14 }}>
              {data.sources.map((row) => (
                <SourceRow key={row.source} row={row} max={max} />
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
