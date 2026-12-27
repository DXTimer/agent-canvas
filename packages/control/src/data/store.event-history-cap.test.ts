import { describe, expect, test } from "bun:test";
import { EVENT_HISTORY_CAP, capEventHistory } from "./store";

// The trim keeps a floor of records per session so no session is starved by a
// noisier neighbour, and a global cap so the log cannot grow without bound.
// Those two pulled against each other: the floor ran over every session with no
// budget of its own, so a large enough fleet made it outvote the cap entirely —
// 3,900 records retained for 78 sessions, 25,000 for 500. The cap stopped being
// a cap exactly when it mattered most.

function events(sessions: number, perSession: number) {
  const out: { timestamp: string; sessionId: string }[] = [];
  for (let s = 0; s < sessions; s += 1) {
    for (let i = 0; i < perSession; i += 1) {
      out.push({
        timestamp: new Date(Date.UTC(2026, 7, 31, 0, 0, 0) + i * 1000).toISOString(),
        sessionId: `session-${s}`,
      });
    }
  }
  return out;
}

describe("event history cap", () => {
  test("never retains more than the cap, however large the fleet", () => {
    for (const sessions of [40, 78, 200, 500]) {
      const kept = capEventHistory(events(sessions, 100));
      expect(kept.length).toBeLessThanOrEqual(EVENT_HISTORY_CAP);
    }
  });

  test("every session still keeps something, which is what the floor is for", () => {
    // 500 sessions cannot each keep 50 within a 2,000 budget, but none may be
    // dropped entirely — the per-session view reads from this.
    const kept = capEventHistory(events(500, 100));
    const represented = new Set(kept.map((event) => event.sessionId));
    expect(represented.size).toBe(500);
  });

  test("a small fleet is untouched by the sharing", () => {
    // Ten sessions of 100 fit under the cap, so nothing is trimmed at all.
    const all = events(10, 100);
    expect(capEventHistory(all)).toHaveLength(all.length);
  });

  test("what it keeps is the newest", () => {
    const kept = capEventHistory(events(100, 100));
    const oldest = new Date(Date.UTC(2026, 7, 31, 0, 0, 0)).toISOString();
    // The very first second of each session is the first thing to go.
    expect(kept.some((event) => event.timestamp === oldest)).toBe(false);
  });
});
