import { strict as assert } from "node:assert";
import test from "node:test";

import { TerminalPaneRegistry, type RegistryEntry } from "./terminalPaneRegistry";

function entry(log: string[], name: string): RegistryEntry {
  return {
    mounted: false,
    disposed: false,
    dispose() {
      this.disposed = true;
      log.push(name);
    },
  };
}

test("re-acquiring a cached entry reuses it instead of building another", () => {
  const log: string[] = [];
  const registry = new TerminalPaneRegistry<RegistryEntry>(3);
  let built = 0;
  const make = () => {
    built += 1;
    return entry(log, `e${built}`);
  };
  const first = registry.acquire("a", make);
  registry.release("a");
  const again = registry.acquire("a", make);
  assert.equal(built, 1, "a warm terminal must not be rebuilt");
  assert.equal(again, first);
});

test("eviction drops the oldest unmounted entry once over the limit", () => {
  const log: string[] = [];
  const registry = new TerminalPaneRegistry<RegistryEntry>(2);
  for (const key of ["a", "b"]) {
    registry.acquire(key, () => entry(log, key));
    registry.release(key);
  }
  registry.acquire("c", () => entry(log, "c"));
  assert.deepEqual(log, ["a"], "the least recently used entry is the one disposed");
  assert.deepEqual(registry.keys(), ["b", "c"]);
});

test("re-acquiring refreshes position so the session you return to survives", () => {
  const log: string[] = [];
  const registry = new TerminalPaneRegistry<RegistryEntry>(2);
  for (const key of ["a", "b"]) {
    registry.acquire(key, () => entry(log, key));
    registry.release(key);
  }
  registry.acquire("a", () => entry(log, "a2")); // touch "a"
  registry.release("a");
  registry.acquire("c", () => entry(log, "c"));
  assert.deepEqual(log, ["b"], "'b' is now the stale one, not 'a'");
});

test("a mounted entry is never evicted", () => {
  const log: string[] = [];
  const registry = new TerminalPaneRegistry<RegistryEntry>(1);
  registry.acquire("visible", () => entry(log, "visible")); // stays mounted
  registry.acquire("second", () => entry(log, "second"));
  registry.release("second");
  registry.acquire("third", () => entry(log, "third"));
  registry.release("third");
  assert.equal(log.includes("visible"), false, "the on-screen terminal must survive");
  assert.ok(registry.peek("visible"));
});

test("forget disposes immediately, for a socket that died off screen", () => {
  const log: string[] = [];
  const registry = new TerminalPaneRegistry<RegistryEntry>(3);
  registry.acquire("dead", () => entry(log, "dead"));
  registry.release("dead");
  registry.forget("dead");
  assert.deepEqual(log, ["dead"]);
  assert.equal(registry.peek("dead"), undefined);
  // The next visit builds a fresh one rather than adopting a dead terminal.
  let rebuilt = 0;
  registry.acquire("dead", () => {
    rebuilt += 1;
    return entry(log, "dead2");
  });
  assert.equal(rebuilt, 1);
});

test("clear disposes everything", () => {
  const log: string[] = [];
  const registry = new TerminalPaneRegistry<RegistryEntry>(3);
  for (const key of ["a", "b"]) registry.acquire(key, () => entry(log, key));
  registry.clear();
  assert.deepEqual(log.sort(), ["a", "b"]);
  assert.equal(registry.size, 0);
});

test("idle expiry releases resources, but reacquisition cancels stale expiry", async () => {
  const log: string[] = [];
  const registry = new TerminalPaneRegistry<RegistryEntry>(3, 15);
  const first = registry.acquire("a", () => entry(log, "a"));
  registry.release("a");
  assert.equal(
    registry.acquire("a", () => entry(log, "unexpected")),
    first,
  );
  registry.acquire("b", () => entry(log, "b"));
  registry.release("b");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(log, ["b"]);
  assert.equal(registry.peek("a"), first);
  registry.release("a");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(log, ["b", "a"]);
  assert.equal(registry.size, 0);
  assert.notEqual(
    registry.acquire("a", () => entry(log, "new")),
    first,
  );
  registry.clear();
});
