import { expect, test } from "bun:test";

import {
  chunkIndexAt,
  cumulativeStarts,
  estimateChunkDuration,
  estimateChunkDurations,
  formatPlaybackTime,
} from "./chunk-timing";

test("a chunk's estimate scales with its length and inversely with the rate", () => {
  const slow = estimateChunkDuration("a".repeat(300), 1);
  const fast = estimateChunkDuration("a".repeat(300), 2);

  expect(slow).toBeCloseTo(20, 5);
  expect(fast).toBeCloseTo(10, 5);
});

// A chunk that estimates to nothing would be skipped by `chunkIndexAt` and
// never reachable by a seek.
test("even a one-word chunk has a non-zero duration", () => {
  expect(estimateChunkDuration("Yes.", 2)).toBeGreaterThan(0);
});

test("cumulative starts carry one extra entry holding the total", () => {
  const starts = cumulativeStarts([2, 3, 5]);

  expect(starts).toEqual([0, 2, 5, 10]);
});

test("a second is placed in the chunk that contains it", () => {
  const starts = cumulativeStarts([2, 3, 5]);

  expect(chunkIndexAt(starts, 0)).toBe(0);
  expect(chunkIndexAt(starts, 1.9)).toBe(0);
  expect(chunkIndexAt(starts, 2)).toBe(1);
  expect(chunkIndexAt(starts, 4.9)).toBe(1);
  expect(chunkIndexAt(starts, 5)).toBe(2);
});

// Pressing +15s near the end means "the last sentence", not "off the end".
test("a time past the end lands on the last chunk, and a negative one on the first", () => {
  const starts = cumulativeStarts([2, 3, 5]);

  expect(chunkIndexAt(starts, 999)).toBe(2);
  expect(chunkIndexAt(starts, -10)).toBe(0);
});

test("a single-chunk message resolves every time to chunk zero", () => {
  const starts = cumulativeStarts(estimateChunkDurations(["The tests pass."], 1));

  expect(chunkIndexAt(starts, 0)).toBe(0);
  expect(chunkIndexAt(starts, 100)).toBe(0);
});

test("times render as a listener reads a player", () => {
  expect(formatPlaybackTime(0)).toBe("0:00");
  expect(formatPlaybackTime(42)).toBe("0:42");
  expect(formatPlaybackTime(198)).toBe("3:18");
  expect(formatPlaybackTime(3847)).toBe("1:04:07");
});

// Kokoro cannot know the total until the last sentence is synthesised, and a
// guess in that slot would make the number jump as it sharpened.
test("an unknown duration renders as a dash rather than a zero", () => {
  expect(formatPlaybackTime(null)).toBe("—");
  expect(formatPlaybackTime(Number.NaN)).toBe("—");
});
