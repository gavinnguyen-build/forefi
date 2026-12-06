/**
 * Every 24px icon on the canvas, with the exact paths and stroke settings from
 * design/*.dc.html. Add an icon only by copying it from a design file.
 */
import React from "react";
import Svg, { Circle, Path, Rect } from "react-native-svg";
import { C } from "./theme";

type Def = {
  /** stroke width; 0 = filled icon */
  sw: number;
  cap?: boolean;
  join?: boolean;
  body: (color: string) => React.ReactNode;
};

const P = (d: string) => () => <Path d={d} />;

const ICONS = {
  back: { sw: 2.5, cap: true, join: true, body: P("M15 5l-7 7 7 7") },
  arrow: { sw: 2.5, cap: true, join: true, body: P("M5 12h14M13 6l6 6-6 6") },
  close: { sw: 2.5, cap: true, join: true, body: P("M6 6l12 12M18 6L6 18") },
  photo: {
    sw: 2,
    cap: true,
    join: true,
    body: () => (
      <>
        <Rect x={3} y={5} width={18} height={14} rx={2} />
        <Circle cx={9} cy={10} r={2} />
        <Path d="M21 16l-5-5-8 8" />
      </>
    ),
  },
  similar: { sw: 2, cap: true, join: true, body: P("M8 4h10v10M16 8H6v12h10z") },
  check: { sw: 2.5, cap: true, join: true, body: P("M5 12l5 5 9-10") },
  apple: {
    sw: 0,
    body: P(
      "M16.4 12.6c0-2.4 2-3.5 2-3.6-1.1-1.6-2.8-1.8-3.4-1.8-1.4-.1-2.8.9-3.5.9s-1.8-.9-3-.8c-1.5 0-3 .9-3.8 2.3-1.6 2.8-.4 7 1.2 9.3.8 1.1 1.7 2.4 2.9 2.3 1.2 0 1.6-.7 3-.7s1.8.7 3 .7c1.3 0 2.1-1.1 2.8-2.3.9-1.3 1.3-2.6 1.3-2.6s-2.5-1-2.5-3.7zM14.2 5.6c.6-.8 1.1-1.8 1-2.9-.9 0-2 .6-2.7 1.4-.6.7-1.1 1.8-1 2.8 1 .1 2-.5 2.7-1.3z",
    ),
  },
  card: {
    sw: 2,
    body: () => (
      <>
        <Rect x={3} y={6} width={18} height={13} rx={2} />
        <Path d="M3 10h18" />
      </>
    ),
  },
  blocked: {
    sw: 2.5,
    cap: true,
    body: () => (
      <>
        <Circle cx={12} cy={12} r={9} />
        <Path d="M6 6l12 12" />
      </>
    ),
  },
  search: {
    sw: 2,
    cap: true,
    body: () => (
      <>
        <Circle cx={11} cy={11} r={7} />
        <Path d="M20 20l-4-4" />
      </>
    ),
  },
  home: { sw: 2, join: true, body: P("M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z") },
  plus: { sw: 3, cap: true, body: P("M12 5v14M5 12h14") },
  portfolio: { sw: 2, cap: true, body: P("M4 19V9M10 19V5M16 19v-7M22 19H2") },
  bell: {
    sw: 2,
    cap: true,
    body: () => (
      <>
        <Path d="M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8" />
        <Path d="M10 20a2 2 0 0 0 4 0" />
      </>
    ),
  },
  comment: { sw: 2, join: true, body: P("M4 5h16v11H9l-5 4z") },
  share: { sw: 2, cap: true, join: true, body: P("M12 3v13M7 8l5-5 5 5M5 14v6h14v-6") },
  star: { sw: 2, join: true, body: P("M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z") },
  bolt: { sw: 2, cap: true, join: true, body: P("M13 2L4 14h7l-1 8 9-12h-7z") },
  chevron: { sw: 2.5, cap: true, body: P("M9 6l6 6-6 6") },
  settings: {
    sw: 2,
    cap: true,
    body: () => (
      <>
        <Circle cx={12} cy={12} r={3} />
        <Path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1" />
      </>
    ),
  },
  clock: {
    sw: 2,
    cap: true,
    body: () => (
      <>
        <Circle cx={12} cy={12} r={9} />
        <Path d="M12 7v5l3 2" />
      </>
    ),
  },
  trend: { sw: 2.5, cap: true, join: true, body: P("M4 16l6-6 4 4 6-7") },
  shield: {
    sw: 2,
    cap: true,
    join: true,
    body: () => (
      <>
        <Path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z" />
        <Path d="M9 12l2 2 4-4" />
      </>
    ),
  },
  telegram: { sw: 0, body: P("M21 4L3 11l5 2 2 6 3-4 5 4z") },
  link: {
    sw: 2,
    cap: true,
    body: P("M10 14a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-1 1M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l1-1"),
  },
  save: { sw: 2, cap: true, join: true, body: P("M12 4v11M7 10l5 5 5-5M5 20h14") },
  faceid: {
    sw: 2,
    cap: true,
    body: P(
      "M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M9 9v1M15 9v1M12 9v4h-1M9 16c1.7 1 4.3 1 6 0",
    ),
  },
} satisfies Record<string, Def>;

export type IconName = keyof typeof ICONS;

export function Icon({ name, size = 20, color = C.text, filled }: { name: IconName; size?: number; color?: string; filled?: boolean }) {
  const d: Def = ICONS[name];
  const solid = d.sw === 0 || filled;
  return (
    <Svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={solid ? color : "none"}
      stroke={solid ? "none" : color}
      strokeWidth={solid ? 0 : d.sw}
      strokeLinecap={d.cap ? "round" : "butt"}
      strokeLinejoin={d.join ? "round" : "miter"}
    >
      {d.body(color)}
    </Svg>
  );
}

/** Google "G" from 01 Sign in (four-colour, fixed). */
export function GoogleG({ size = 18 }: { size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24">
      <Path d="M21.6 12.2c0-.7-.1-1.4-.2-2H12v3.8h5.4a4.6 4.6 0 0 1-2 3v2.5h3.2c1.9-1.7 3-4.3 3-7.3z" fill="#4285F4" />
      <Path d="M12 22c2.7 0 5-.9 6.6-2.4l-3.2-2.5c-.9.6-2 1-3.4 1-2.6 0-4.8-1.8-5.6-4.1H3.1v2.6A10 10 0 0 0 12 22z" fill="#34A853" />
      <Path d="M6.4 14c-.2-.6-.3-1.3-.3-2s.1-1.4.3-2V7.4H3.1a10 10 0 0 0 0 9.2z" fill="#FBBC05" />
      <Path d="M12 5.9c1.5 0 2.8.5 3.8 1.5l2.9-2.9A10 10 0 0 0 3.1 7.4L6.4 10c.8-2.3 3-4.1 5.6-4.1z" fill="#EA4335" />
    </Svg>
  );
}
