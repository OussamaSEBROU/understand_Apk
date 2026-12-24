import { describe, expect, it } from "vitest";
import { cuesToUnits, displayEndMs, wordsToUnits } from "./subtitleUnits";

describe("subtitle units", () => {
  it("keeps real word timing and splits at pauses", () => {
    const words = "so today we talk about memories and why sleep matters".split(" ").map((text, i) => ({ text, startMs: 1000 + i * 300 + (i > 5 ? 900 : 0) }));
    const units = wordsToUnits(words);
    expect(units.length).toBe(2);
    expect(units[0].startMs).toBe(1000);
    expect(units[1].startMs).toBe(1000 + 6 * 300 + 900);
    expect(units[0].endMs).toBeLessThanOrEqual(units[1].startMs);
  });

  it("splits long manual cues proportionally without overlap", () => {
    const units = cuesToUnits([{ startMs: 0, endMs: 9000, text: "A long caption, with several parts, that keeps going and going until it is far too long for one subtitle line. Done." }]);
    expect(units.length).toBeGreaterThan(1);
    units.forEach((unit, i) => i > 0 && expect(unit.startMs).toBeGreaterThanOrEqual(units[i - 1].endMs));
  });

  it("never extends a line past the next one", () => {
    const unit = { id: 0, startMs: 0, endMs: 1000, text: "x" };
    expect(displayEndMs(unit, "a".repeat(200), 2500)).toBeLessThanOrEqual(2480);
  });
});
