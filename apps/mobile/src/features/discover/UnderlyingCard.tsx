/** Crew price markets: the asset's recorded price against the market's level ("Solana price" vs the $59.54 line). */
import React from "react";
import { View } from "react-native";
import Svg, { Circle, Path } from "react-native-svg";
import type { UnderlyingChart } from "@forefi/shared-types";
import { C } from "@/ui/theme";
import { Txt } from "@/ui/kit";
import { timePath } from "@/ui/market";
import { dayTime } from "@/lib/format";
import { shortPrice } from "./price";

export function UnderlyingCard({ data, width, live }: { data: UnderlyingChart; width: number; live: boolean }) {
  const unit = data.unit === "$" ? "$" : "";
  const level = Number(data.level);
  const pts = data.points.map((p) => ({ t: p.t, c: Number(p.p) })).filter((p) => Number.isFinite(p.c));
  const last = data.points[data.points.length - 1];
  const yesNow = last ? (data.op === ">" ? Number(last.p) > level : Number(last.p) < level) : null;
  const word = data.op === ">" ? "above" : "below";
  const h = 110;
  const padY = 14;
  const vals = [...pts.map((p) => p.c), level];
  const lo0 = Math.min(...vals);
  const hi0 = Math.max(...vals);
  const pad = (hi0 - lo0) * 0.15 || Math.abs(level) * 0.002 || 1;
  const lo = lo0 - pad;
  const hi = hi0 + pad;
  const levelY = padY + (1 - (level - lo) / (hi - lo)) * (h - padY * 2);
  const w = width - 32;
  const t0 = pts.length ? pts[0]!.t : 0;
  const t1 = pts.length ? pts[pts.length - 1]!.t : 1;
  const lastY = pts.length ? padY + (1 - (pts[pts.length - 1]!.c - lo) / (hi - lo)) * (h - padY * 2) : 0;
  const color = yesNow === null || !live ? C.text2 : yesNow ? C.yes : C.noText;

  return (
    <View style={{ backgroundColor: C.card, borderRadius: 18, padding: 16, gap: 10 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
        <View style={{ flex: 1, gap: 3 }}>
          <Txt s={15} w="semi">{`${data.name} price`}</Txt>
          <Txt s={13} c={C.muted}>{`YES if ${word} ${unit}${shortPrice(data.level)} at ${dayTime(data.at)}`}</Txt>
        </View>
        {last ? (
          <View style={{ alignItems: "flex-end", gap: 2 }}>
            <Txt w="display" s={22} c={color}>{`${unit}${shortPrice(last.p)}`}</Txt>
            <Txt s={13} w="semi" c={color}>
              {live ? (yesNow ? "YES for now" : "NO for now") : "Last recorded"}
            </Txt>
          </View>
        ) : null}
      </View>
      {pts.length >= 2 ? (
        <Svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} accessibilityRole="image" accessibilityLabel={`${data.name} price ${last ? `${unit}${shortPrice(last.p)}` : ""}, level ${unit}${shortPrice(data.level)}`}>
          <Path d={`M0 ${levelY.toFixed(1)} H${w}`} stroke={C.purpleText} strokeWidth={1.5} strokeDasharray="5 5" />
          <Path d={timePath(pts, w, h, padY, lo, hi, t0, t1)} fill="none" stroke={C.sky} strokeWidth={2.5} strokeLinejoin="round" />
          <Circle cx={w - 4} cy={lastY} r={4} fill={C.sky} />
        </Svg>
      ) : (
        <Txt s={14} c={C.muted}>
          The price line fills in over the next minutes.
        </Txt>
      )}
      {pts.length >= 2 ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 16 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View style={{ width: 14, height: 3, borderRadius: 2, backgroundColor: C.sky }} />
            <Txt s={13} c={C.muted}>
              {data.symbol}
            </Txt>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View style={{ width: 14, height: 0, borderTopWidth: 2, borderStyle: "dashed", borderColor: C.purpleText }} />
            <Txt s={13} c={C.muted}>{`Level ${unit}${shortPrice(data.level)}`}</Txt>
          </View>
          <Txt s={13} c={C.faint} style={{ marginLeft: "auto" }}>
            Pyth price
          </Txt>
        </View>
      ) : null}
    </View>
  );
}
