import { expect, test } from "bun:test";
import { readWorkflowAuthoringCatalog, workflowAuthoringCatalogEntry } from "./authoring-catalog";

test("catalogs paginate without losing exact references or overflowing harness results", () => {
  const entries = Array.from({ length: 112 }, (_, i) =>
    workflowAuthoringCatalogEntry("reusableWorkflows", {
      reference: {
        workflowId: `workflow-${i}`,
        version: 3,
        digest: `sha256:${String(i).padStart(64, "0")}`,
      },
      title: `Reusable ${i}`,
      inputs: [],
      outputs: [],
    }),
  );
  const keys: string[] = [];
  let request: Record<string, unknown> | undefined = { kind: "reusableWorkflows" };
  while (request) {
    const result = readWorkflowAuthoringCatalog(entries, request);
    expect(JSON.stringify(result).length).toBeLessThan(12_000);
    if (!("items" in result)) throw new Error("Expected catalog page");
    for (const item of result.items) {
      keys.push(item.key);
      const detail = readWorkflowAuthoringCatalog(entries, item.read.request);
      expect(detail).toHaveProperty("value.reference", JSON.parse(item.key));
    }
    request = result.next?.request;
  }
  expect(keys).toEqual(entries.map((entry) => entry.key));
});

test("large state contracts remain inspectable through bounded sections and safe pointers", () => {
  const properties = Object.fromEntries(
    Array.from({ length: 150 }, (_, i) => [
      `field/${i}`,
      { type: "string", description: "Detailed field contract. ".repeat(700) },
    ]),
  );
  const entries = [
    workflowAuthoringCatalogEntry("handlers", {
      id: "handler",
      version: 1,
      title: "Large handler",
      state: [{ schema: { type: "object", properties } }],
    }),
  ];
  const pending: Record<string, unknown>[] = [{ kind: "handlers", key: entries[0]!.key }];
  let reads = 0;
  while (pending.length) {
    const result = readWorkflowAuthoringCatalog(entries, pending.shift());
    expect(JSON.stringify(result).length).toBeLessThan(12_000);
    if ("entries" in result)
      for (const entry of result.entries) if ("read" in entry) pending.push(entry.read.request);
    if ("next" in result && result.next) pending.push(result.next.request);
    reads++;
  }
  expect(reads).toBeGreaterThan(150);
  expect(() =>
    readWorkflowAuthoringCatalog(entries, {
      kind: "handlers",
      key: entries[0]!.key,
      path: "/__proto__",
    }),
  ).toThrow("does not exist");
  expect(() =>
    readWorkflowAuthoringCatalog(entries, { kind: "handlers", key: "fabricated" }),
  ).toThrow("unavailable");
});
