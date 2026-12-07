/**
 * Deterministic traits for the generated fox avatars (seed = user id).
 * Pure — no React — so it can be unit-tested and memoised.
 * Colours are canvas tokens only (theme.ts).
 */
import { AVATAR_COLORS, C } from "./theme";

export const EARS = ["pointy", "tall", "round", "floppy"] as const;
export const EYES = ["open", "wink", "happy", "big"] as const;
export const ACCESSORIES = ["none", "cap", "glasses", "headphones", "star", "bow"] as const;

/** Fur = [top, bottom] gradient + inner-ear colour. Fi's own coat is the first one. */
export const FURS = [
  { key: "fi", top: C.sky, bottom: C.purple, ear: C.purpleText },
  { key: "rose", top: C.noText, bottom: C.no, ear: C.purple },
  { key: "mint", top: C.yes, bottom: C.sky, ear: C.purple },
  { key: "lilac", top: C.purpleText, bottom: C.purple, ear: C.noText },
  { key: "frost", top: C.white, bottom: C.skySoft, ear: C.noText },
  { key: "shadow", top: C.line2, bottom: C.cardHi, ear: C.purpleText },
] as const;

/** Second stop of the background gradient (first stop = the user's avatarColor). */
const BG_PARTNERS = [C.purple, C.purpleTint, C.sky, C.no, C.yesTint] as const;
/** Accessory colours. */
const TRIM = [C.purple, C.no, C.yes, C.sky, C.night] as const;

export type Ear = (typeof EARS)[number];
export type Eye = (typeof EYES)[number];
export type Accessory = (typeof ACCESSORIES)[number];
export type Fur = (typeof FURS)[number];

export interface AvatarTraits {
  /** stable key for SVG ids / memo */
  key: string;
  bgFrom: string;
  bgTo: string;
  fur: Fur;
  ear: Ear;
  eye: Eye;
  accessory: Accessory;
  trim: string;
  /** mirror the face horizontally */
  flip: boolean;
}

/** FNV-1a 32-bit followed by a murmur3 finaliser so nearby ids spread out. */
export function hashSeed(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Number of distinct generated looks (ignoring the user's own colour). */
export const COMBINATIONS = FURS.length * EARS.length * EYES.length * ACCESSORIES.length * BG_PARTNERS.length * TRIM.length * 2;

const norm = (c: string) => c.trim().toUpperCase();

const cache = new Map<string, AvatarTraits>();

export function avatarTraits(seed: string, avatarColor: string): AvatarTraits {
  const ck = seed + "|" + avatarColor;
  const hit = cache.get(ck);
  if (hit) return hit;

  let h = hashSeed(seed || "?");
  const pick = <T,>(arr: readonly T[]): T => {
    const v = arr[h % arr.length] as T;
    h = Math.floor(h / arr.length) || hashSeed(String(h) + seed);
    return v;
  };

  const base = norm(avatarColor || AVATAR_COLORS[0]);
  // Fur must not melt into the background: skip coats whose top colour is the avatar colour.
  const furs = FURS.filter((f) => norm(f.top) !== base);
  const fur = pick(furs);
  const ear = pick(EARS);
  const eye = pick(EYES);
  const accessory = pick(ACCESSORIES);
  const partners = BG_PARTNERS.filter((p) => norm(p) !== base && norm(p) !== norm(fur.top));
  const bgTo = pick(partners);
  const avoid = [norm(fur.top), norm(fur.bottom), base, norm(bgTo)];
  const trims = TRIM.filter((t) => !avoid.includes(norm(t)));
  const trim = pick(trims);
  const flip = pick([false, true]);

  const t: AvatarTraits = {
    key: [fur.key, ear, eye, accessory, bgTo, trim, flip ? 1 : 0, base].join("-").replace(/[^a-zA-Z0-9-]/g, ""),
    bgFrom: avatarColor || AVATAR_COLORS[0],
    bgTo,
    fur,
    ear,
    eye,
    accessory,
    trim,
    flip,
  };
  if (cache.size > 2000) cache.clear();
  cache.set(ck, t);
  return t;
}
