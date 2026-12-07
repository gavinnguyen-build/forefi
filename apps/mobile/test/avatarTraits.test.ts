import { describe, expect, it, vi } from "vitest";
import { ACCESSORIES, COMBINATIONS, EARS, EYES, FURS, avatarTraits, hashSeed } from "../src/ui/avatarTraits";
import { AVATAR_COLORS, C } from "../src/ui/theme";

const PALETTE = new Set(Object.values(C).map((c) => c.toUpperCase()));
const ids = Array.from({ length: 2000 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);

describe("avatarTraits", () => {
  it("same id → same traits (and the cache does not change the answer)", () => {
    const a = avatarTraits("bf8059b0-94a4-59e6-a647-d7743e15620c", C.sky);
    const b = avatarTraits("bf8059b0-94a4-59e6-a647-d7743e15620c", C.sky);
    expect(b).toBe(a);
    expect(hashSeed("bf8059b0-94a4-59e6-a647-d7743e15620c")).toBe(hashSeed("bf8059b0-94a4-59e6-a647-d7743e15620c"));
    // fixed snapshot so a refactor cannot silently reshuffle everyone's face
    expect(hashSeed("forefi")).toBe(3465188489);
    expect(a.key).toBe("mint-pointy-open-bow-FF4D8D-0C0A14-0-5CE1FF");
  });

  it("is stable across fresh module loads (no hidden state)", async () => {
    const before = ids.slice(0, 50).map((id) => avatarTraits(id, C.noText).key);
    vi.resetModules();
    const fresh = await import("../src/ui/avatarTraits");
    expect(ids.slice(0, 50).map((id) => fresh.avatarTraits(id, C.noText).key)).toEqual(before);
  });

  it("keeps the user's colour as the background base", () => {
    for (const color of AVATAR_COLORS) expect(avatarTraits("x", color).bgFrom).toBe(color);
  });

  it("never paints the fur, background end or accessory in the base colour", () => {
    for (const [i, id] of ids.entries()) {
      const color = AVATAR_COLORS[i % AVATAR_COLORS.length] as string;
      const t = avatarTraits(id, color);
      expect(t.fur.top.toUpperCase()).not.toBe(color.toUpperCase());
      expect(t.bgTo.toUpperCase()).not.toBe(color.toUpperCase());
      expect(t.trim.toUpperCase()).not.toBe(color.toUpperCase());
      expect(t.trim.toUpperCase()).not.toBe(t.bgTo.toUpperCase());
      for (const c of [t.bgTo, t.trim, t.fur.top, t.fur.bottom, t.fur.ear]) expect(PALETTE.has(c.toUpperCase())).toBe(true);
    }
  });

  it("spreads users over the trait space (≥200 distinct looks, every trait used)", () => {
    expect(COMBINATIONS).toBeGreaterThanOrEqual(200);
    const keys = new Set<string>();
    const seen = { ear: new Set<string>(), eye: new Set<string>(), acc: new Set<string>(), fur: new Set<string>() };
    for (const [i, id] of ids.entries()) {
      const t = avatarTraits(id, AVATAR_COLORS[i % AVATAR_COLORS.length] as string);
      keys.add(t.key);
      seen.ear.add(t.ear);
      seen.eye.add(t.eye);
      seen.acc.add(t.accessory);
      seen.fur.add(t.fur.key);
    }
    expect(keys.size).toBeGreaterThanOrEqual(200);
    expect(seen.ear.size).toBe(EARS.length);
    expect(seen.eye.size).toBe(EYES.length);
    expect(seen.acc.size).toBe(ACCESSORIES.length);
    expect(seen.fur.size).toBe(FURS.length);
  });
});
