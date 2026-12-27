import { expect, test } from "bun:test";
import { createMaestroVoice } from "./voice";
import type { MaestroUtterance } from "@agent-canvas/shared";
test("speak waits for the owning client's actual playback acknowledgment", async () => {
  const published: MaestroUtterance[] = [];
  const voice = createMaestroVoice({
    onUtterance: async (item) => {
      published.push(item);
    },
  });
  try {
    const lease = voice.start("maestro", "client");
    let completed = false;
    const promise = voice.speak("maestro", 1, "Hello").then((value) => {
      completed = true;
      return value;
    });
    await Promise.resolve();
    expect(completed).toBe(false);
    const item = published[0]!;
    expect(() => voice.acknowledge("maestro", lease.id, "client", item.id, "completed")).toThrow(
      "actual start",
    );
    expect(() =>
      voice.acknowledge("maestro", lease.id, "client", item.id, "started", undefined, 2),
    ).toThrow("stale");
    voice.acknowledge("maestro", lease.id, "client", item.id, "started");
    await Promise.resolve();
    expect(completed).toBe(false);
    expect(() => voice.acknowledge("maestro", lease.id, "other", item.id, "completed")).toThrow();
    voice.acknowledge("maestro", lease.id, "client", item.id, "completed");
    expect((await promise).state).toBe("completed");
    expect(() => voice.acknowledge("maestro", lease.id, "client", item.id, "started")).toThrow(
      "stale",
    );
  } finally {
    voice.dispose();
  }
});
test("lease expiry and fresh chat transfer interrupt pending playback without accepting stale acknowledgments", async () => {
  let time = Date.now();
  const voice = createMaestroVoice({ now: () => time, onUtterance: async () => {} });
  try {
    const lease = voice.start("old", "client");
    const speech = voice.speak("old", 1, "Hello");
    const item = voice.utterances("old")[0]!;
    const transferred = voice.transfer("old", "next")!;
    expect((await speech).state).toBe("interrupted");
    expect(transferred.clientId).toBe("client");
    expect(() => voice.acknowledge("old", lease.id, "client", item.id, "completed")).toThrow();
    const waiting = voice.speak("next", 2, "Next");
    time += 30_001;
    expect(voice.lease("next")).toBeUndefined();
    expect((await waiting).state).toBe("interrupted");
  } finally {
    voice.dispose();
  }
});
test("takeover is explicit and tool cancellation settles its wait", async () => {
  const voice = createMaestroVoice({ onUtterance: async () => {} });
  try {
    voice.start("s", "first");
    expect(() => voice.start("s", "second")).toThrow();
    voice.start("s", "second", true);
    const controller = new AbortController();
    const speech = voice.speak("s", 3, "Hello", controller.signal);
    controller.abort();
    expect((await speech).state).toBe("interrupted");
  } finally {
    voice.dispose();
  }
});
