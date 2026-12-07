/**
 * Hand-built flat cover scenes for markets without a photo (crew markets mostly).
 * Same style as the canvas skyline: flat shapes on the category tile colour.
 * Picked deterministically by market id: `pickScene(seed, category)`.
 * Every scene is drawn in a 318×124 box; `focus` is the x the square crop centres on.
 */
import React from "react";
import Svg, { Circle, Ellipse, G, Line, Path, Rect, Text as SvgText } from "react-native-svg";
import { C, F } from "./theme";
import { hashSeed } from "./avatarTraits";
import { BTC_COIN, type Coin } from "./coin";

const W = 318;
const H = 124;
const BTC = "#F7931A"; // canvas crypto glyph

const DOME = "#CAD7F5"; // canvas politics glyph
const CLOUD = "#CFEFFF"; // canvas skyline cloud
const DEEP = "#0E2438"; // canvas skyline buildings

type Pool = "crypto" | "sports" | "civic" | "city" | "culture";
interface Scene {
  bg: string;
  focus: number;
  draw: (coin: Coin) => React.ReactElement;
}

const stars = (pts: [number, number, number?][], fill: string = C.text) => pts.map(([x, y, r = 1.4], i) => <Circle key={`s${i}`} cx={x} cy={y} r={r} fill={fill} opacity={0.7} />);

// ───────────── crypto ─────────────
const cryptoCoin: Scene = {
  bg: "#3A250C",
  focus: 210,
  draw: (coin) => (
    <G>
      {stars([[20, 18], [64, 30], [120, 12], [150, 40], [290, 20], [300, 90], [276, 104, 1]])}
      <Path d="M0 112 L40 96 L70 102 L110 76 L140 84 L180 52 L210 58 L300 26" stroke={C.yes} strokeWidth={4} strokeLinecap="round" strokeLinejoin="round" fill="none" />
      <Path d="M0 112 L40 96 L70 102 L110 76 L140 84 L180 52 L210 58 L300 26 L300 124 L0 124 Z" fill={C.yes} opacity={0.12} />
      <Circle cx={230} cy={58} r={36} fill={coin.color} />
      <Circle cx={230} cy={58} r={28} fill="none" stroke={C.white} strokeWidth={3} opacity={0.35} />
      <SvgText x={230} y={71} textAnchor="middle" fontFamily={F.display} fontWeight="700" fontSize={38} fill={C.white}>
        {coin.symbol}
      </SvgText>
      <Path d="M206 32 A36 36 0 0 1 248 26" stroke={C.white} strokeWidth={4} strokeLinecap="round" opacity={0.5} fill="none" />
      {[0, 1, 2, 3].map((i) => (
        <G key={i}>
          <Rect x={52} y={112 - i * 9} width={40} height={9} fill={coin.color} />
          <Ellipse cx={72} cy={112 - i * 9} rx={20} ry={5} fill={coin.color} />
          <Ellipse cx={72} cy={112 - i * 9} rx={20} ry={5} fill={C.white} opacity={0.3} />
        </G>
      ))}
    </G>
  ),
};

const cryptoRocket: Scene = {
  bg: C.purpleTint,
  focus: 160,
  draw: (coin) => (
    <G>
      {stars([[16, 20], [44, 70], [90, 16], [128, 96], [210, 18], [250, 100], [300, 30], [282, 70, 1]])}
      <Circle cx={262} cy={46} r={22} fill={C.purpleText} />
      <Ellipse cx={262} cy={46} rx={38} ry={9} fill="none" stroke={C.noText} strokeWidth={3.5} transform="rotate(-18 262 46)" />
      <Circle cx={254} cy={40} r={5} fill={C.white} opacity={0.3} />
      <Circle cx={48} cy={40} r={12} fill={coin.color} />
      <G transform="rotate(35 160 62)">
        <Path d="M150 96 Q160 120 170 96 Z" fill={C.no} />
        <Path d="M154 96 Q160 110 166 96 Z" fill={C.noText} />
        <Path d="M146 82 L134 98 L148 94 Z" fill={C.sky} />
        <Path d="M174 82 L186 98 L172 94 Z" fill={C.sky} />
        <Path d="M160 20 C176 36 176 70 172 96 L148 96 C144 70 144 36 160 20 Z" fill={C.text} />
        <Circle cx={160} cy={56} r={8} fill={C.sky} stroke={C.purple} strokeWidth={3} />
        <Path d="M160 20 C168 28 171 34 172 40 L148 40 C149 34 152 28 160 20 Z" fill={C.no} />
      </G>
      <Path d="M70 118 Q100 104 126 112" stroke={C.white} strokeWidth={3} strokeLinecap="round" opacity={0.25} fill="none" />
    </G>
  ),
};

const cryptoCandles: Scene = {
  bg: "#3A250C",
  focus: 150,
  draw: (coin) => {
    const c: [number, number, number, boolean][] = [
      [30, 84, 18, true], [56, 76, 22, false], [82, 70, 24, true], [108, 56, 28, true], [134, 64, 18, false], [160, 46, 30, true], [186, 38, 26, true], [212, 44, 16, false], [238, 26, 30, true], [264, 18, 26, true],
    ];
    return (
      <G>
        <Path d="M0 100 H318 M0 70 H318 M0 40 H318" stroke={C.white} strokeWidth={1} opacity={0.08} />
        {c.map(([x, y, h, up], i) => (
          <G key={i}>
            <Line x1={x} y1={y - 8} x2={x} y2={y + h + 8} stroke={up ? C.yes : C.no} strokeWidth={2} />
            <Rect x={x - 7} y={y} width={14} height={h} rx={3} fill={up ? C.yes : C.no} />
          </G>
        ))}
        <Path d="M20 110 Q120 96 170 70 T300 14" stroke={C.white} strokeWidth={2.5} strokeDasharray="6 7" strokeLinecap="round" fill="none" opacity={0.5} />
        <Circle cx={296} cy={96} r={14} fill={coin.color} />
        <SvgText x={296} y={102} textAnchor="middle" fontFamily={F.display} fontWeight="700" fontSize={16} fill={C.white}>
          {coin.symbol}
        </SvgText>
      </G>
    );
  },
};

// ───────────── sports ─────────────
const sportsStadium: Scene = {
  bg: "#0F2E22",
  focus: 159,
  draw: () => (
    <G>
      <Path d="M40 0 L10 124 H70 Z M278 0 L248 124 H308 Z" fill={C.white} opacity={0.06} />
      {[40, 278].map((x) => (
        <G key={x}>
          <Rect x={x - 2} y={14} width={4} height={60} fill={C.line2} />
          <Rect x={x - 12} y={6} width={24} height={12} rx={3} fill={C.text} />
          <Circle cx={x - 6} cy={12} r={2} fill={C.yes} />
          <Circle cx={x} cy={12} r={2} fill={C.yes} />
          <Circle cx={x + 6} cy={12} r={2} fill={C.yes} />
        </G>
      ))}
      <Path d="M0 64 Q159 34 318 64 V82 H0 Z" fill={C.cardHi} />
      {Array.from({ length: 24 }, (_, i) => (
        <Circle key={i} cx={8 + i * 13} cy={66 - Math.sin((i / 23) * Math.PI) * 12} r={3} fill={[C.no, C.sky, C.yes, C.purpleText][i % 4]} opacity={0.8} />
      ))}
      <Path d="M0 80 Q159 64 318 80 V124 H0 Z" fill={C.yes} opacity={0.45} />
      <Path d="M0 96 Q159 82 318 96 M0 112 Q159 100 318 112" stroke={C.yes} strokeWidth={8} opacity={0.25} fill="none" />
      <Ellipse cx={159} cy={100} rx={40} ry={9} fill="none" stroke={C.white} strokeWidth={2.5} opacity={0.7} />
      <Circle cx={159} cy={92} r={10} fill={C.text} />
      <Path d="M159 87 l4 3 -1.5 4.5 h-5 l-1.5 -4.5 z" fill={C.night} />
    </G>
  ),
};

const sportsGoal: Scene = {
  bg: "#0F2E22",
  focus: 200,
  draw: () => (
    <G>
      <Path d="M0 96 H318 V124 H0 Z" fill={C.yes} opacity={0.45} />
      <Path d="M0 104 H318" stroke={C.yes} strokeWidth={6} opacity={0.3} />
      <G opacity={0.35}>
        {Array.from({ length: 13 }, (_, i) => (
          <Line key={`v${i}`} x1={70 + i * 12} y1={24} x2={70 + i * 12} y2={96} stroke={C.white} strokeWidth={1.2} />
        ))}
        {Array.from({ length: 7 }, (_, i) => (
          <Line key={`h${i}`} x1={64} y1={30 + i * 11} x2={220} y2={30 + i * 11} stroke={C.white} strokeWidth={1.2} />
        ))}
      </G>
      <Path d="M62 98 V22 H222 V98" stroke={C.text} strokeWidth={6} strokeLinejoin="round" fill="none" />
      <Circle cx={250} cy={62} r={20} fill={C.text} />
      <Path d="M250 52 l9.5 7 -3.6 11 h-11.8 l-3.6 -11 z" fill={C.night} />
      <Path d="M250 42 v10 M269 56 l-9.5 3 M262 79 l-6 -9 M238 79 l6 -9 M231 56 l9.5 3" stroke={C.night} strokeWidth={2} />
      <Path d="M282 50 H308 M286 62 H314 M282 74 H304" stroke={C.yes} strokeWidth={4} strokeLinecap="round" opacity={0.6} />
    </G>
  ),
};

const sportsHoop: Scene = {
  bg: "#13304A",
  focus: 192,
  draw: () => (
    <G>
      <Path d="M0 104 H318 V124 H0 Z" fill="#3A250C" />
      <Path d="M0 104 H318" stroke={BTC} strokeWidth={2} opacity={0.6} />
      <Rect x={226} y={10} width={6} height={94} fill={C.line2} />
      <Rect x={150} y={14} width={84} height={56} rx={4} fill={C.text} />
      <Rect x={174} y={34} width={36} height={24} fill="none" stroke={C.no} strokeWidth={3} />
      <Ellipse cx={192} cy={64} rx={22} ry={5} fill="none" stroke={C.no} strokeWidth={4} />
      <Path d="M172 66 L180 92 H204 L212 66 M182 66 L188 92 M202 66 L196 92 M176 78 H208" stroke={C.white} strokeWidth={1.6} opacity={0.7} fill="none" />
      <Circle cx={92} cy={46} r={22} fill={BTC} />
      <Path d="M70 46 H114 M92 24 V68 M77 30 Q92 46 77 62 M107 30 Q92 46 107 62" stroke={C.night} strokeWidth={2} fill="none" opacity={0.7} />
      <Path d="M40 98 Q56 60 72 62" stroke={C.white} strokeWidth={2.5} strokeDasharray="4 6" strokeLinecap="round" fill="none" opacity={0.4} />
      {stars([[20, 20], [130, 90], [290, 30], [300, 80]], C.skySoft)}
    </G>
  ),
};

// ───────────── economy / politics ─────────────
const civicCapitol: Scene = {
  bg: "#16233F",
  focus: 159,
  draw: () => (
    <G>
      <Circle cx={262} cy={30} r={14} fill={C.text} opacity={0.9} />
      <Circle cx={268} cy={26} r={12} fill="#16233F" />
      {stars([[30, 20], [70, 40], [210, 14], [300, 60], [20, 70]])}
      <Path d="M126 52 A33 30 0 0 1 192 52 Z" fill={DOME} />
      <Rect x={156} y={10} width={6} height={14} fill={DOME} />
      <Circle cx={159} cy={9} r={4} fill={DOME} />
      <Rect x={132} y={50} width={54} height={6} fill={DOME} />
      <Path d="M86 70 L159 56 L232 70 Z" fill={DOME} />
      {[96, 114, 132, 150, 168, 186, 204].map((x) => (
        <Rect key={x} x={x} y={72} width={8} height={34} fill={DOME} />
      ))}
      <Rect x={80} y={106} width={158} height={8} rx={1} fill={DOME} />
      <Rect x={70} y={114} width={178} height={10} fill={DOME} opacity={0.8} />
      {[50, 268].map((x, i) => (
        <G key={x}>
          <Rect x={x} y={52} width={3} height={72} fill={C.line2} />
          <Path d={`M${x + 3} 54 h26 l-6 8 6 8 h-26 z`} fill={i ? C.no : C.sky} />
        </G>
      ))}
    </G>
  ),
};

const civicBars: Scene = {
  bg: "#16233F",
  focus: 200,
  draw: () => (
    <G>
      <Path d="M30 108 H290" stroke={C.line2} strokeWidth={3} strokeLinecap="round" />
      {[
        [48, 30],
        [84, 44],
        [120, 38],
        [156, 58],
        [192, 70],
        [228, 86],
      ].map(([x, h], i) => (
        <Rect key={i} x={x} y={106 - (h as number)} width={24} height={h as number} rx={5} fill={i === 5 ? C.yes : i % 2 ? C.sky : DOME} opacity={i === 5 ? 1 : 0.85} />
      ))}
      <Path d="M44 70 L96 56 L132 62 L168 40 L204 30 L252 12" stroke={C.yes} strokeWidth={4} strokeLinecap="round" strokeLinejoin="round" fill="none" />
      <Path d="M240 8 L256 10 L252 26" stroke={C.yes} strokeWidth={4} strokeLinecap="round" strokeLinejoin="round" fill="none" />
      <Circle cx={286} cy={44} r={16} fill={C.yes} opacity={0.2} />
      <SvgText x={286} y={51} textAnchor="middle" fontFamily={F.display} fontWeight="700" fontSize={20} fill={C.yes}>
        $
      </SvgText>
    </G>
  ),
};

const civicBallot: Scene = {
  bg: "#16233F",
  focus: 159,
  draw: () => (
    <G>
      {stars([[24, 24], [60, 90], [270, 20], [296, 96], [240, 70]])}
      <G transform="rotate(-8 159 30)">
        <Rect x={134} y={6} width={50} height={40} rx={4} fill={C.text} />
        <Path d="M146 26 l8 8 16 -18" stroke={C.yes} strokeWidth={5} strokeLinecap="round" strokeLinejoin="round" fill="none" />
      </G>
      <Path d="M104 54 H214 L224 70 H94 Z" fill={C.sky} />
      <Rect x={136} y={58} width={46} height={5} rx={2.5} fill={C.night} />
      <Rect x={98} y={70} width={122} height={54} fill={DOME} />
      <Rect x={98} y={70} width={122} height={8} fill={C.night} opacity={0.15} />
      <Circle cx={159} cy={98} r={12} fill={C.purple} />
      <Path d="M159 91 l2.2 4.5 5 .7 -3.6 3.5 .9 5 -4.5 -2.4 -4.5 2.4 .9 -5 -3.6 -3.5 5 -.7 z" fill={C.white} />
      {[[40, 50, C.no], [70, 30, C.yes], [252, 40, C.purpleText], [282, 60, C.sky]].map(([x, y, c], i) => (
        <Rect key={i} x={x as number} y={y as number} width={10} height={6} rx={2} fill={c as string} transform={`rotate(${i * 35 - 30} ${x} ${y})`} />
      ))}
    </G>
  ),
};

// ───────────── weather / city / crew ─────────────
const citySkyline: Scene = {
  bg: "#13304A",
  focus: 159,
  draw: () => (
    <G>
      <Rect x={20} y={64} width={22} height={60} fill={DEEP} />
      <Rect x={48} y={44} width={18} height={80} fill={DEEP} />
      <Rect x={72} y={72} width={26} height={52} fill={DEEP} />
      <Path d="M120 124 V40 L132 20 L144 40 V124 Z" fill={DEEP} />
      <Rect x={156} y={58} width={24} height={66} fill={DEEP} />
      <Rect x={190} y={80} width={30} height={44} fill={DEEP} />
      <Rect x={230} y={50} width={20} height={74} fill={DEEP} />
      <Rect x={260} y={68} width={34} height={56} fill={DEEP} />
      <Path d="M200 40a14 14 0 0 1 2-28 18 18 0 0 1 34 6 12 12 0 0 1-2 22z" fill={CLOUD} opacity={0.9} />
      <Path d="M30 10l-6 14M70 4l-6 14M110 14l-6 14M160 6l-6 14M210 52l-6 14M240 50l-6 14M280 8l-6 14M60 40l-6 14M180 30l-6 14" stroke={C.sky} strokeWidth={2.4} strokeLinecap="round" opacity={0.8} />
    </G>
  ),
};

const citySunset: Scene = {
  bg: C.purpleTint,
  focus: 170,
  draw: () => (
    <G>
      <Rect x={0} y={0} width={W} height={60} fill={C.purple} opacity={0.35} />
      <Circle cx={170} cy={70} r={34} fill={C.noText} />
      <Path d="M136 62 H204 M138 72 H202 M142 82 H198" stroke={C.purpleTint} strokeWidth={4} opacity={0.5} />
      <Path d="M30 34a10 10 0 0 1 2-20 13 13 0 0 1 24 4 9 9 0 0 1-1 16z" fill={C.noText} opacity={0.5} />
      <Path d="M240 28a10 10 0 0 1 2-20 13 13 0 0 1 24 4 9 9 0 0 1-1 16z" fill={C.noText} opacity={0.5} />
      <Path d="M0 92 Q60 70 120 88 T240 84 T318 80 V124 H0 Z" fill={C.purple} opacity={0.75} />
      <Path d="M0 108 Q80 88 170 104 T318 98 V124 H0 Z" fill="#1F1538" />
      {[[30, 100, 10, 18], [44, 94, 12, 24], [250, 92, 14, 26], [266, 98, 10, 20], [280, 88, 12, 30]].map(([x, y, w, h], i) => (
        <Rect key={i} x={x} y={y} width={w} height={h} fill="#1F1538" />
      ))}
      {[[47, 100], [253, 98], [283, 94], [283, 104]].map(([x, y], i) => (
        <Rect key={`w${i}`} x={x} y={y} width={3} height={3} fill={C.noText} />
      ))}
    </G>
  ),
};

const cityNight: Scene = {
  bg: C.sheetDim,
  focus: 150,
  draw: () => {
    const b: [number, number, number][] = [[10, 70, 28], [42, 50, 22], [68, 80, 30], [102, 36, 26], [132, 62, 34], [170, 46, 24], [198, 74, 30], [232, 40, 28], [264, 66, 22], [290, 54, 28]];
    return (
      <G>
        {stars([[20, 14], [60, 30], [96, 12], [150, 22], [196, 10], [300, 24], [130, 40, 1]])}
        <Circle cx={250} cy={22} r={12} fill={C.text} />
        <Circle cx={256} cy={18} r={10} fill={C.sheetDim} />
        {b.map(([x, y, w], i) => (
          <G key={i}>
            <Rect x={x} y={y} width={w} height={H - y} fill={i % 2 ? C.card : C.cardHi} />
            {Array.from({ length: Math.floor((H - y - 10) / 12) }, (_, r) =>
              Array.from({ length: Math.floor((w - 6) / 8) }, (_, k) => ((r * 7 + k * 3 + i) % 4 === 0 ? <Rect key={`${r}-${k}`} x={x + 5 + k * 8} y={y + 8 + r * 12} width={4} height={5} fill={(r + k + i) % 3 ? C.skySoft : C.yes} opacity={0.8} /> : null)),
            )}
          </G>
        ))}
        <Rect x={113} y={22} width={4} height={14} fill={C.cardHi} />
        <Circle cx={115} cy={20} r={2.5} fill={C.no} />
      </G>
    );
  },
};

// ───────────── culture / other ─────────────
const cultureStage: Scene = {
  bg: "#1F1538",
  focus: 159,
  draw: () => (
    <G>
      <Path d="M90 0 L120 110 H60 Z M228 0 L258 110 H198 Z" fill={C.white} opacity={0.07} />
      <Path d="M159 0 L200 110 H118 Z" fill={C.purpleText} opacity={0.14} />
      <Path d="M0 0 H54 Q44 50 60 110 H0 Z" fill={C.no} />
      <Path d="M318 0 H264 Q274 50 258 110 H318 Z" fill={C.no} />
      <Path d="M18 0 Q14 50 22 110 M36 0 Q30 50 40 110 M300 0 Q304 50 296 110 M282 0 Q288 50 278 110" stroke={C.noTint} strokeWidth={3} opacity={0.6} fill="none" />
      <Path d="M0 0 H318 V12 Q159 24 0 12 Z" fill={C.noText} />
      <Rect x={0} y={108} width={W} height={16} fill={C.cardHi} />
      <Line x1={159} y1={58} x2={159} y2={108} stroke={C.muted} strokeWidth={4} />
      <Path d="M146 108 H172" stroke={C.muted} strokeWidth={4} strokeLinecap="round" />
      <Rect x={150} y={36} width={18} height={26} rx={9} fill={C.text} />
      <Path d="M150 46 H168 M150 52 H168" stroke={C.muted} strokeWidth={1.5} />
      <Path d="M100 40 l2 5 5 .6 -3.8 3.4 1 5 -4.2 -2.6 -4.2 2.6 1 -5 -3.8 -3.4 5 -.6 z" fill={C.yes} />
      <Path d="M222 26 l2 5 5 .6 -3.8 3.4 1 5 -4.2 -2.6 -4.2 2.6 1 -5 -3.8 -3.4 5 -.6 z" fill={C.sky} />
    </G>
  ),
};

const cultureMusic: Scene = {
  bg: "#1F1538",
  focus: 130,
  draw: () => (
    <G>
      <Circle cx={130} cy={62} r={50} fill={C.night} />
      {[42, 34, 26].map((r) => (
        <Circle key={r} cx={130} cy={62} r={r} fill="none" stroke={C.line2} strokeWidth={1.5} />
      ))}
      <Circle cx={130} cy={62} r={16} fill={C.no} />
      <Circle cx={130} cy={62} r={3} fill={C.night} />
      <Path d="M96 30 A46 46 0 0 1 150 20" stroke={C.white} strokeWidth={4} strokeLinecap="round" opacity={0.25} fill="none" />
      <G fill={C.purpleText}>
        <Path d="M214 30 V76" stroke={C.purpleText} strokeWidth={4} />
        <Path d="M214 30 L248 20 V66" stroke={C.purpleText} strokeWidth={4} fill="none" />
        <Ellipse cx={206} cy={78} rx={10} ry={7} />
        <Ellipse cx={240} cy={68} rx={10} ry={7} />
      </G>
      <Path d="M282 50 V88" stroke={C.sky} strokeWidth={4} />
      <Ellipse cx={275} cy={90} rx={9} ry={6} fill={C.sky} />
      <Path d="M282 50 Q296 56 292 70" stroke={C.sky} strokeWidth={4} fill="none" strokeLinecap="round" />
      <Path d="M20 100 Q40 80 60 100 T100 100" stroke={C.yes} strokeWidth={3} fill="none" strokeLinecap="round" opacity={0.6} />
      {stars([[30, 24], [190, 104], [300, 20], [250, 108]])}
    </G>
  ),
};

const cultureTicket: Scene = {
  bg: C.purpleTint,
  focus: 159,
  draw: () => (
    <G>
      {[[30, 20, C.no, 20], [70, 96, C.yes, -30], [250, 16, C.sky, 40], [290, 90, C.noText, -10], [40, 64, C.purpleText, 60], [276, 54, C.yes, 15], [210, 104, C.sky, 70], [100, 14, C.noText, -50]].map(([x, y, c, a], i) => (
        <Rect key={i} x={x as number} y={y as number} width={12} height={6} rx={2} fill={c as string} transform={`rotate(${a} ${x} ${y})`} />
      ))}
      <G transform="rotate(-6 159 62)">
        <Path d="M99 30 H219 V50 A12 12 0 0 0 219 74 V94 H99 V74 A12 12 0 0 0 99 50 Z" fill={C.noText} />
        <Path d="M190 34 V90" stroke={C.purpleTint} strokeWidth={2.5} strokeDasharray="5 5" />
        <Path d="M146 46 l4.4 9 9.9 1.4 -7.2 7 1.7 9.8 -8.8 -4.6 -8.8 4.6 1.7 -9.8 -7.2 -7 9.9 -1.4 z" fill={C.white} />
        <Rect x={196} y={50} width={14} height={24} rx={3} fill={C.purpleTint} opacity={0.5} />
      </G>
    </G>
  ),
};

const POOLS: Record<Pool, Scene[]> = {
  crypto: [cryptoCoin, cryptoRocket, cryptoCandles],
  sports: [sportsStadium, sportsGoal, sportsHoop],
  civic: [civicCapitol, civicBars, civicBallot],
  city: [citySkyline, citySunset, cityNight],
  culture: [cultureStage, cultureMusic, cultureTicket],
};

const poolFor = (category?: string | null): Pool => {
  switch (category) {
    case "crypto":
      return "crypto";
    case "sports":
      return "sports";
    case "politics":
    case "economy":
      return "civic";
    case "weather":
    case "local":
    case "crew":
      return "city";
    case "culture":
    case "trending":
    case "other":
      return "culture";
    default:
      return "city";
  }
};

/** Same market id → same scene. With no seed: the canvas skyline. */
export function pickScene(seed?: string | null, category?: string | null): Scene {
  const pool = POOLS[poolFor(category)];
  if (!seed) return pool[0] as Scene;
  return pool[hashSeed(seed) % pool.length] as Scene;
}

/** Full-width cover scene (sliced to fill `h`). */
export const CoverScene = React.memo(function CoverScene({ seed, category, h, coin = BTC_COIN }: { seed?: string | null; category?: string | null; h: number; coin?: Coin }) {
  const s = pickScene(seed, category);
  const body = React.useMemo(() => s.draw(coin), [s, coin]);
  return (
    <Svg width="100%" height={h} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid slice" style={{ backgroundColor: s.bg }}>
      <Rect width={W} height={H} fill={s.bg} />
      {body}
    </Svg>
  );
});

/** Square crop of the scene around its focus (market header tile). */
export const SceneTile = React.memo(function SceneTile({ seed, category, size, coin = BTC_COIN }: { seed?: string | null; category?: string | null; size: number; coin?: Coin }) {
  const s = pickScene(seed, category);
  const body = React.useMemo(() => s.draw(coin), [s, coin]);
  const x = Math.min(Math.max(s.focus - H / 2, 0), W - H);
  return (
    <Svg width={size} height={size} viewBox={`${x} 0 ${H} ${H}`}>
      <Rect width={W} height={H} fill={s.bg} />
      {body}
    </Svg>
  );
});
