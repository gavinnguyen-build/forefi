import { describe, expect, it } from "vitest";
import { formatBps, formatDuration, formatPriceCents, formatShares, formatUsd, ratioBps, timeLeft, toBigInt } from "@/lib/format";

describe("money formatting from bigint strings", () => {
  it("formats USDC micros without floats", () => {
    expect(formatUsd("0")).toBe("$0.00");
    expect(formatUsd("1000000")).toBe("$1.00");
    expect(formatUsd("1234567890")).toBe("$1,234.57");
    expect(formatUsd("-2500000")).toBe("-$2.50");
    expect(formatUsd("4999")).toBe("$0.00");
    expect(formatUsd("5000")).toBe("$0.01");
    expect(formatUsd(null)).toBe("—");
  });

  it("keeps precision beyond Number.MAX_SAFE_INTEGER", () => {
    expect(formatUsd("9007199254740993000000")).toBe("$9,007,199,254,740,993.00");
    expect(formatUsd("123456789012345678901234")).toBe("$123,456,789,012,345,678.90");
  });

  it("rejects anything that is not an integer", () => {
    expect(() => toBigInt("1.5")).toThrow();
    expect(() => toBigInt("1e6")).toThrow();
    expect(() => toBigInt(0.1)).toThrow();
    expect(toBigInt(" 42 ")).toBe(42n);
  });

  it("formats shares and prices", () => {
    expect(formatShares("12500000")).toBe("12.5");
    expect(formatShares("1000000000000")).toBe("1,000,000");
    expect(formatShares("1")).toBe("0.000001");
    expect(formatPriceCents("640000")).toBe("64¢");
    expect(formatPriceCents("645000")).toBe("64.5¢");
    expect(formatPriceCents(null)).toBe("—");
  });

  it("computes ratios in basis points", () => {
    expect(ratioBps(80, 100)).toBe(8000);
    expect(ratioBps("1", "3")).toBe(3333);
    expect(ratioBps("5", "0")).toBeNull();
    expect(ratioBps("79999999999999999999", "100000000000000000000")).toBe(7999);
    expect(formatBps(8000)).toBe("80.00%");
    expect(formatBps(3333)).toBe("33.33%");
    expect(formatBps(null)).toBe("—");
  });

  it("formats durations and deadlines", () => {
    expect(formatDuration(42_000)).toBe("42s");
    expect(formatDuration(3_723_000)).toBe("1h 2m");
    expect(formatDuration(90_000_000)).toBe("1d 1h");
    const now = new Date("2026-12-07T00:00:00Z");
    expect(timeLeft(new Date("2026-12-07T03:02:00Z"), now)).toBe("3h 2m left");
    expect(timeLeft(new Date("2026-12-06T23:55:00Z"), now)).toBe("ended 5m 0s ago");
    expect(timeLeft(null, now)).toBe("—");
  });
});
