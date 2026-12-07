/**
 * Generated fox avatar (Fi's family). Drawn in a 100×100 box and clipped by the
 * parent circle. Traits come from `avatarTraits(seed, avatarColor)`; the
 * background starts from the user's avatarColor so colour coding still reads.
 */
import React from "react";
import Svg, { Circle, Defs, Ellipse, G, LinearGradient, Path, Rect, Stop } from "react-native-svg";
import { C } from "./theme";
import { avatarTraits, type AvatarTraits } from "./avatarTraits";

const MIRROR = "translate(100 0) scale(-1 1)";
/** Shrink the fox a touch around the bottom centre so the ears sit inside the circle. */
const FIT = "translate(6 12) scale(0.88)";

/** Left ear (outer, inner); the right ear is the mirror. */
const EAR_PATHS: Record<AvatarTraits["ear"], [string, string]> = {
  pointy: ["M14 58 Q12 30 22 12 Q38 22 48 38 Z", "M21 48 Q20 32 25 21 Q35 28 41 38 Z"],
  tall: ["M16 58 Q14 26 22 2 Q38 20 48 38 Z", "M22 48 Q21 28 25 13 Q35 26 41 38 Z"],
  round: ["M12 58 Q6 22 28 18 Q44 22 48 38 Z", "M19 50 Q16 30 28 26 Q38 29 41 39 Z"],
  floppy: ["M14 58 Q12 30 22 12 Q38 22 48 38 Z", "M21 48 Q20 32 25 21 Q35 28 41 38 Z"],
};
/** Folded right ear for "floppy" (drawn unmirrored). */
const FLOP = ["M52 38 Q64 22 78 18 Q92 22 96 40 Q86 36 82 44 L86 58 Z", "M59 39 Q67 29 77 26 Q82 32 79 45 Z"];

const HEAD = "M50 28 C71 28 83 41 84 55 C85 62 90 68 95 72 C85 77 76 87 62 93 C56 96 44 96 38 93 C24 87 15 77 5 72 C10 68 15 62 16 55 C17 41 29 28 50 28 Z";
const MASK = "M5 72 C18 68 27 60 38 60 C45 60 48 64 50 68 C52 64 55 60 62 60 C73 60 82 68 95 72 C85 77 76 87 62 93 C56 96 44 96 38 93 C24 87 15 77 5 72 Z";
const SPARKLE = "M87 28 Q89 37 97 39 Q89 41 87 50 Q85 41 77 39 Q85 37 87 28 Z";

function Eye({ x, kind, small }: { x: number; kind: "open" | "closed" | "big"; small: boolean }) {
  const y = 71;
  if (kind === "closed") return <Path d={`M${x - 6} ${y + 1} Q${x} ${y - 6} ${x + 6} ${y + 1}`} stroke={C.night} strokeWidth={small ? 4 : 3.2} strokeLinecap="round" fill="none" />;
  const r = kind === "big" ? 7 : small ? 6.5 : 5.6;
  return (
    <G>
      <Circle cx={x} cy={y} r={r} fill={C.night} />
      <Circle cx={x - r * 0.32} cy={y - r * 0.36} r={r * 0.34} fill={C.white} />
      {kind === "big" && !small ? <Circle cx={x + r * 0.35} cy={y + r * 0.35} r={r * 0.16} fill={C.white} /> : null}
    </G>
  );
}

function FoxSvg({ t, size }: { t: AvatarTraits; size: number }) {
  const small = size < 36;
  const id = `fx${t.key}`;
  const [earOut, earIn] = EAR_PATHS[t.ear];
  const left: "open" | "closed" | "big" = t.eye === "happy" ? "closed" : t.eye === "big" ? "big" : "open";
  const right: "open" | "closed" | "big" = t.eye === "open" ? "open" : t.eye === "big" ? "big" : "closed";
  const star = t.trim === C.night ? C.yes : t.trim;
  const bowColor = t.trim === C.night ? C.no : t.trim;
  return (
    <Svg width={size} height={size} viewBox="0 0 100 100">
      <Defs>
        <LinearGradient id={`${id}b`} x1="0" y1="0" x2="1" y2="1">
          <Stop offset="0" stopColor={t.bgFrom} />
          <Stop offset="1" stopColor={t.bgTo} />
        </LinearGradient>
        <LinearGradient id={`${id}f`} x1="0.2" y1="0" x2="0.8" y2="1">
          <Stop offset="0" stopColor={t.fur.top} />
          <Stop offset="1" stopColor={t.fur.bottom} />
        </LinearGradient>
      </Defs>
      <Rect width={100} height={100} fill={`url(#${id}b)`} />
      <G transform={t.flip ? MIRROR : undefined}>
       <G transform={FIT}>
        {/* body */}
        <Ellipse cx={50} cy={114} rx={38} ry={24} fill={`url(#${id}f)`} />
        <Ellipse cx={50} cy={104} rx={14} ry={10} fill={C.white} />
        {/* ears */}
        <Path d={earOut} fill={`url(#${id}f)`} />
        <Path d={earIn} fill={t.fur.ear} opacity={0.85} />
        {t.ear === "floppy" ? (
          <>
            <Path d={FLOP[0]} fill={`url(#${id}f)`} />
            <Path d={FLOP[1]} fill={t.fur.ear} opacity={0.85} />
          </>
        ) : (
          <G transform={MIRROR}>
            <Path d={earOut} fill={`url(#${id}f)`} />
            <Path d={earIn} fill={t.fur.ear} opacity={0.85} />
          </G>
        )}
        {/* head + white mask */}
        <Path d={HEAD} fill={`url(#${id}f)`} />
        <Path d={MASK} fill={C.white} />
        {/* cheeks, eyes, nose */}
        <Ellipse cx={24} cy={81} rx={6} ry={3.5} fill={C.noText} opacity={0.55} />
        <Ellipse cx={76} cy={81} rx={6} ry={3.5} fill={C.noText} opacity={0.55} />
        {t.accessory === "glasses" ? (
          <G>
            <Circle cx={35} cy={71} r={10.5} fill={C.white} opacity={0.25} stroke={t.trim} strokeWidth={small ? 4 : 3} />
            <Circle cx={65} cy={71} r={10.5} fill={C.white} opacity={0.25} stroke={t.trim} strokeWidth={small ? 4 : 3} />
          </G>
        ) : null}
        <Eye x={35} kind={left} small={small} />
        <Eye x={65} kind={right} small={small} />
        {t.accessory === "glasses" ? (
          <G>
            <Circle cx={35} cy={71} r={10.5} fill="none" stroke={t.trim} strokeWidth={small ? 4 : 3} />
            <Circle cx={65} cy={71} r={10.5} fill="none" stroke={t.trim} strokeWidth={small ? 4 : 3} />
            <Path d="M45.5 70 Q50 66 54.5 70" stroke={t.trim} strokeWidth={small ? 4 : 3} fill="none" />
          </G>
        ) : null}
        <Ellipse cx={50} cy={82} rx={4.6} ry={3.4} fill={C.night} />
        {!small ? <Path d="M45 87 Q47.5 90 50 87 Q52.5 90 55 87" stroke={C.night} strokeWidth={1.8} strokeLinecap="round" fill="none" /> : null}
        {/* accessories */}
        {t.accessory === "cap" ? (
          <G>
            <Path d="M28 40 C28 16 72 16 72 40 Z" fill={t.trim} />
            <Path d="M64 37 Q82 33 92 41 Q78 44 64 42 Z" fill={t.trim} />
            <Path d="M30 39 Q50 35 70 39" stroke={C.white} strokeWidth={2.5} opacity={0.5} fill="none" />
            <Circle cx={50} cy={19} r={3} fill={t.trim === C.night ? C.sky : C.night} opacity={0.8} />
          </G>
        ) : null}
        {t.accessory === "headphones" ? (
          <G>
            <Path d="M14 64 C12 24 88 24 86 64" stroke={t.trim} strokeWidth={small ? 8 : 6} strokeLinecap="round" fill="none" />
            <Rect x={6} y={56} width={14} height={22} rx={6} fill={t.trim} />
            <Rect x={80} y={56} width={14} height={22} rx={6} fill={t.trim} />
          </G>
        ) : null}
        {t.accessory === "bow" ? (
          <G>
            <Path d="M30 44 L16 34 Q12 44 16 54 Z" fill={bowColor} stroke={C.white} strokeWidth={small ? 0 : 1.5} strokeLinejoin="round" />
            <Path d="M30 44 L44 34 Q48 44 44 54 Z" fill={bowColor} stroke={C.white} strokeWidth={small ? 0 : 1.5} strokeLinejoin="round" />
            <Circle cx={30} cy={44} r={4.5} fill={bowColor} stroke={C.white} strokeWidth={small ? 0 : 1.5} />
          </G>
        ) : null}
       </G>
        {t.accessory === "star" ? <Path d={SPARKLE} fill={star} stroke={C.white} strokeWidth={small ? 0 : 1.5} /> : null}
      </G>
    </Svg>
  );
}

/** Memoised generated avatar. `size` = rendered px (inside any ring). */
export const FoxAvatar = React.memo(function FoxAvatar({ seed, color, size }: { seed: string; color: string; size: number }) {
  const t = React.useMemo(() => avatarTraits(seed, color), [seed, color]);
  return <FoxSvg t={t} size={size} />;
});
