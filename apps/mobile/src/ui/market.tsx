/** Market visuals shared by feed, explore, market, portfolio: icon tile, cover, sparkline, chart, YES/NO buttons. */
import React from "react";
import { Image, Pressable, View, type StyleProp, type ViewStyle } from "react-native";
import Svg, { Circle, Path, Rect, Text as SvgText } from "react-native-svg";
import type { Category } from "@forefi/shared-types";
import { C, F, sideText, sideTint } from "./theme";
import { Txt } from "./kit";
import { cents } from "@/lib/format";
import { CoverScene, SceneTile } from "./covers";
import { coinFor, type Coin } from "./coin";

/** Tile backgrounds per category, from the canvas. */
const TILE: Record<string, string> = {
  crypto: "#3A250C",
  politics: "#16233F",
  economy: "#16233F",
  sports: "#0F2E22",
  crew: "#13304A",
  weather: "#13304A",
  local: "#13304A",
  culture: "#1F1538",
  trending: "#1F1538",
  other: "#1F1538",
};

function Glyph({ category, size, coin }: { category: string; size: number; coin: Coin }) {
  // The four glyphs drawn on the canvas (48×48 viewBox). Crypto: the canvas ₿ coin, in the named asset's colours.
  if (category === "crypto")
    return (
      <Svg width={size} height={size} viewBox="0 0 48 48">
        <Circle cx={24} cy={24} r={14} fill={coin.color} />
        <SvgText x={24} y={30} textAnchor="middle" fontFamily={F.display} fontWeight="700" fontSize={17} fill="#FFFFFF">
          {coin.symbol}
        </SvgText>
      </Svg>
    );
  if (category === "politics" || category === "economy")
    return (
      <Svg width={size} height={size} viewBox="0 0 48 48">
        <Path d="M10 18 L24 10 L38 18 Z" fill="#CAD7F5" />
        {[12, 19, 26, 33].map((x) => (
          <Rect key={x} x={x} y={20} width={4} height={13} fill="#CAD7F5" />
        ))}
        <Rect x={9} y={34} width={30} height={4} rx={1} fill="#CAD7F5" />
      </Svg>
    );
  if (category === "sports")
    return (
      <Svg width={size} height={size} viewBox="0 0 48 48">
        <Circle cx={24} cy={24} r={13} fill="#F4F2EC" />
        <Path d="M24 17l6 4-2 7h-8l-2-7z" fill="#0C0A14" />
        <Path d="M24 11v6M30 21l6-2M28 28l4 6M20 28l-4 6M18 21l-6-2" stroke="#0C0A14" strokeWidth={1.6} />
      </Svg>
    );
  if (category === "crew" || category === "weather" || category === "local")
    return (
      <Svg width={size} height={size} viewBox="0 0 48 48">
        <Path d="M30 26a7 7 0 0 1 1-14 9 9 0 0 1 17 3 6 6 0 0 1-1 11z" fill="#CFEFFF" opacity={0.9} transform="translate(-13 0)" />
        <Path d="M16 31l-3 7M24 31l-3 7M32 31l-3 7" stroke="#5CE1FF" strokeWidth={2.4} strokeLinecap="round" opacity={0.8} />
      </Svg>
    );
  return (
    <Svg width={size} height={size} viewBox="0 0 48 48">
      <Path d="M24 9l9 15-9 5-9-5z" fill="#B98AFF" />
      <Path d="M24 31l9-5-9 13-9-13z" fill="#8A63D2" />
    </Svg>
  );
}

/** Square icon tile. Canvas sizes: 40 (r10) cards/portfolio, 44 (r12) lists, 60 (r16) market header; `r` for the two artboards that differ (08 Search r11, 10 Market · many answers r15).
 * `scene` (market id): draw the cover scene instead of the glyph when there is no photo — crew market headers.
 * `title`: the market/event title; a crypto market naming Solana/Ethereum gets that coin instead of ₿. */
export function MarketIcon({ imageUrl, category, size = 44, r: radius, scene, title }: { imageUrl?: string | null; category: Category | string; size?: number; r?: number; scene?: string | null; title?: string | null }) {
  const r = radius ?? (size >= 60 ? 16 : size >= 44 ? 12 : 10);
  const [broken, setBroken] = React.useState(false);
  const coin = React.useMemo(() => coinFor(title), [title]);
  return (
    <View style={{ width: size, height: size, borderRadius: r, backgroundColor: TILE[category] ?? TILE.other, alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
      {imageUrl && !broken ? <Image source={{ uri: imageUrl }} style={{ width: size, height: size }} onError={() => setBroken(true)} /> : scene ? <SceneTile seed={scene} category={category} size={size} coin={coin} /> : <Glyph category={category} size={size} coin={coin} />}
    </View>
  );
}

/**
 * Cover photo block for crew markets (124 on feed, 96 on explore). Without a photo it draws one of the
 * hand-built category scenes, picked by `seed` (market id) — no seed = the canvas skyline.
 */
export function Cover({ imageUrl, h = 124, seed, category, title }: { imageUrl?: string | null; h?: number; seed?: string | null; category?: Category | string | null; title?: string | null }) {
  const [broken, setBroken] = React.useState(false);
  const coin = React.useMemo(() => coinFor(title), [title]);
  return (
    <View style={{ height: h, borderRadius: 16, backgroundColor: "#13304A", overflow: "hidden" }}>
      {imageUrl && !broken ? <Image source={{ uri: imageUrl }} style={{ width: "100%", height: h }} resizeMode="cover" onError={() => setBroken(true)} /> : <CoverScene seed={seed} category={category ?? "crew"} h={h} coin={coin} />}
    </View>
  );
}

function linePath(values: number[], w: number, h: number, pad: number, lo?: number, hi?: number): string {
  if (values.length === 0) return "";
  const min = lo ?? Math.min(...values);
  const max = hi ?? Math.max(...values);
  const span = max - min || 1;
  const n = values.length;
  return values
    .map((v, i) => {
      const x = n === 1 ? w : (i / (n - 1)) * w;
      const y = pad + (1 - (v - min) / span) * (h - pad * 2);
      return `${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(" ");
}

/** 84×28 sparkline on feed cards. */
export function Sparkline({ values, color = C.yes, w = 84, h = 28 }: { values: number[]; color?: string; w?: number; h?: number }) {
  if (values.length < 2) return <View style={{ width: w, height: h }} />;
  return (
    <Svg width={w} height={h} viewBox={`0 0 ${w} ${h}`}>
      <Path d={linePath(values, w, h, 5)} fill="none" stroke={color} strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" />
    </Svg>
  );
}

export interface ChartSeries {
  color: string;
  points: { t: number; c: number }[];
}

/** Path through points placed by time (x) and value (y); `step` holds each value until the next point. */
export function timePath(points: { t: number; c: number }[], w: number, h: number, padY: number, lo: number, hi: number, t0: number, t1: number, step = false): string {
  const span = hi - lo || 1;
  const tspan = t1 - t0 || 1;
  const x = (t: number) => ((t - t0) / tspan) * w;
  const y = (v: number) => padY + (1 - (v - lo) / span) * (h - padY * 2);
  let d = "";
  points.forEach((p, i) => {
    const px = x(p.t).toFixed(1);
    const py = y(p.c).toFixed(1);
    if (i === 0) d += `M${px} ${py}`;
    else if (step) d += ` H${px} V${py}`;
    else d += ` L${px} ${py}`;
  });
  return d;
}

/**
 * Market chart. One series → filled area + end dot (09 Market, h 120, three grid lines).
 * Several series → plain lines (10 Market · many answers, h 84, two grid lines).
 * `timeX`: points sit at their time instead of evenly (sparse series, e.g. crew markets); `step` holds a price until it
 * changes. `lo`/`hi` fix the value range (0–100 for chances).
 */
export function LineChart({ series, width, height = 120, label, timeX, step, lo: fixedLo, hi: fixedHi }: { series: ChartSeries[]; width: number; height?: number; label?: string; timeX?: boolean; step?: boolean; lo?: number; hi?: number }) {
  const single = series.length === 1;
  const all = series.flatMap((s) => s.points.map((p) => p.c));
  const lo = fixedLo ?? (all.length ? Math.min(...all) : 0);
  const hi = fixedHi ?? (all.length ? Math.max(...all) : 100);
  const ts = series.flatMap((s) => s.points.map((p) => p.t));
  const t0 = ts.length ? Math.min(...ts) : 0;
  const t1 = ts.length ? Math.max(...ts) : 1;
  const padY = single ? 20 : 14;
  const grid = single ? [height - 20, height / 2, 20] : [height - 22, 22];
  return (
    <Svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} accessibilityRole="image" accessibilityLabel={label}>
      <Path d={grid.map((y) => `M0 ${y} H${width}`).join(" ")} stroke={C.line} strokeWidth={1} />
      {series.map((s, i) => {
        const vals = s.points.map((p) => p.c);
        if (vals.length < 2) return null;
        const d = timeX ? timePath(s.points, width, height, padY, lo, hi, t0, t1, step) : linePath(vals, width, height, padY, lo, hi);
        const lastY = padY + (1 - ((vals[vals.length - 1] ?? 0) - lo) / (hi - lo || 1)) * (height - padY * 2);
        return (
          <React.Fragment key={i}>
            {single ? <Path d={`${d} L${width} ${height} L0 ${height} Z`} fill={s.color} opacity={0.12} /> : null}
            <Path d={d} fill="none" stroke={s.color} strokeWidth={3} strokeLinejoin="round" />
            {single ? <Circle cx={width - 5} cy={lastY} r={5} fill={s.color} /> : null}
          </React.Fragment>
        );
      })}
    </Svg>
  );
}

/**
 * Tinted two-line YES / NO button (feed crew card: 52 high; market footer uses SolidSide).
 * `label` renames the side in the same colours (Quick rounds: UP on the YES colours, DOWN on the NO colours).
 */
export function TintSide({ outcome, price, onPress, h = 52, inline, style, label: named, disabled }: { outcome: "yes" | "no"; price: string | null; onPress?: () => void; h?: number; inline?: boolean; style?: StyleProp<ViewStyle>; label?: string; disabled?: boolean }) {
  const label = named ?? (outcome === "yes" ? "YES" : "NO");
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`${label} ${cents(price)}`} accessibilityState={{ disabled: !!disabled }} disabled={disabled} onPress={onPress} style={({ pressed }) => [{ flex: 1, height: h, borderRadius: inline ? 12 : 14, backgroundColor: sideTint(outcome), alignItems: "center", justifyContent: "center", opacity: disabled ? 0.45 : pressed ? 0.8 : 1 }, style]}>
      {inline ? (
        <Txt s={14} w="bold" c={sideText(outcome)}>
          {label} {cents(price)}
        </Txt>
      ) : (
        <>
          <Txt s={13} w="semi" c={sideText(outcome)}>
            {label}
          </Txt>
          <Txt s={17} w="semi" c={sideText(outcome)}>
            {cents(price)}
          </Txt>
        </>
      )}
    </Pressable>
  );
}

/**
 * Solid Buy YES / Buy NO footer buttons on 09 Market (58 high, radius 18).
 * `label` renames the side in the same colours (Quick rounds: UP on the YES colours, DOWN on the NO colours).
 */
export function SolidSide({ outcome, price, onPress, label }: { outcome: "yes" | "no"; price: string | null; onPress?: () => void; label?: string }) {
  return (
    <Pressable accessibilityRole="button" onPress={onPress} style={({ pressed }) => ({ flex: 1, height: 58, borderRadius: 18, backgroundColor: outcome === "yes" ? C.yes : C.no, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.85 : 1 })}>
      <Txt s={13} w="bold" c={C.night}>
        {label ?? (outcome === "yes" ? "Buy YES" : "Buy NO")}
      </Txt>
      <Txt s={18} w="bold" c={C.night}>
        {cents(price)}
      </Txt>
    </Pressable>
  );
}
