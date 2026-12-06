/**
 * Forefi design tokens — copied from the canvas "Forefi — Mascot & UI/UX"
 * (design/*.dc.html). Do not invent new colours or sizes; add a token only if
 * the canvas uses it.
 */
export const C = {
  night: "#0C0A14", //   screen background
  sheetDim: "#08060F", // behind bottom sheets
  card: "#17142A",
  cardHi: "#272240", //  chips, secondary buttons, skeleton
  line: "#221D36", //    hairlines, skeleton low
  line2: "#2F2A4A", //   outlines, grabber, inactive progress
  text: "#F4F2EC",
  text2: "#CAC5DE",
  muted: "#A6A1BD",
  faint: "#77708F",
  purple: "#9945FF",
  purpleText: "#B98AFF",
  purpleTint: "#2A1A4A",
  yes: "#14F195",
  yesTint: "#0E3326",
  no: "#FF4D8D",
  noText: "#FF8CB8",
  noTint: "#3A1230",
  white: "#FFFFFF",
  sky: "#5CE1FF",
  skySoft: "#9FE7FF",
} as const;

/** Avatar / series colours used on the canvas, in order. */
export const AVATAR_COLORS = [C.sky, C.noText, C.yes, C.purpleText, C.skySoft] as const;
export const SERIES_COLORS = [C.yes, C.purpleText, C.sky, C.noText] as const;

/** Font families (loaded in src/app/_layout.tsx). The canvas uses Fredoka 700 for display and Inter 400/500/600/700. */
export const F = {
  display: "Fredoka_700Bold",
  displaySemi: "Fredoka_600SemiBold",
  displayMed: "Fredoka_500Medium",
  body: "Inter_400Regular",
  med: "Inter_500Medium",
  semi: "Inter_600SemiBold",
  bold: "Inter_700Bold",
} as const;

export const sideColor = (o: "yes" | "no") => (o === "yes" ? C.yes : C.no);
export const sideText = (o: "yes" | "no") => (o === "yes" ? C.yes : C.noText);
export const sideTint = (o: "yes" | "no") => (o === "yes" ? C.yesTint : C.noTint);
