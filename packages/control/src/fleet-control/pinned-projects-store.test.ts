import { expect, test } from "bun:test";

import {
  readPinnedProjects,
  togglePinnedProject,
  writePinnedProjects,
} from "./pinned-projects-store";

function memoryStorage(seed: Record<string, string> = {}) {
  const entries = new Map(Object.entries(seed));
  return {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => void entries.set(key, value),
  };
}

test("a pin survives a round trip through storage", () => {
  const storage = memoryStorage();
  writePinnedProjects(["Agent Canvas"], storage);
  expect(readPinnedProjects(storage)).toEqual(["Agent Canvas"]);
});

test("toggling adds then removes a project without touching the others", () => {
  expect(togglePinnedProject(["Alpha"], "Beta")).toEqual(["Alpha", "Beta"]);
  expect(togglePinnedProject(["Alpha", "Beta"], "Alpha")).toEqual(["Beta"]);
});

test("pinning a project twice does not duplicate it", () => {
  const storage = memoryStorage();
  writePinnedProjects(["Alpha", "Alpha"], storage);
  expect(readPinnedProjects(storage)).toEqual(["Alpha"]);
});

test("corrupt or absent storage reads as nothing pinned rather than throwing", () => {
  expect(readPinnedProjects(memoryStorage())).toEqual([]);
  expect(readPinnedProjects(null)).toEqual([]);
  expect(
    readPinnedProjects(memoryStorage({ "agent-canvas:pinned-projects:v1": "{not json" })),
  ).toEqual([]);
  expect(
    readPinnedProjects(memoryStorage({ "agent-canvas:pinned-projects:v1": '{"a":1}' })),
  ).toEqual([]);
  expect(
    readPinnedProjects(memoryStorage({ "agent-canvas:pinned-projects:v1": '["Alpha",7,""]' })),
  ).toEqual(["Alpha"]);
});

test("writing to absent storage is a no-op rather than a crash", () => {
  expect(() => writePinnedProjects(["Alpha"], null)).not.toThrow();
});
