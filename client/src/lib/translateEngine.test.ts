import { describe, expect, it } from "vitest";
import { buildCues, pickNextBatch, splitIntoBatches } from "./translateEngine";

const units = Array.from({ length: 120 }, (_, i) => ({ id: i, startMs: i * 3000, endMs: i * 3000 + 2500, text: `x${i}` }));

describe("translation engine", () => {
  it("translates the part being watched first", () => {
    const batches = splitIntoBatches(units);
    expect(pickNextBatch(batches, new Set([0, 1, 2]), 200_000)?.index).toBe(1);
    expect(pickNextBatch(batches, new Set([0]), 300_000)?.index).toBe(0);
  });

  it("takes timing only from the source units", () => {
    const cues = buildCues(units.slice(0, 2), new Map([[0, "a"], [1, "b"]]));
    expect(cues[1].startMs).toBe(3000);
  });
});
