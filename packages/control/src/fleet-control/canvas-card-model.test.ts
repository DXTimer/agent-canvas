import { expect, test } from "bun:test";

import { buildCanvasCardModels, createCanvasCardModelCache } from "./canvas-card-model";
import type { CanvasNode } from "./types";

function node(overrides: Partial<CanvasNode> = {}): CanvasNode {
  return {
    id: "node-a",
    type: "text",
    kind: "text",
    glyph: "◆",
    glyphColor: "#fff",
    title: "Node A",
    port: "blue",
    ...overrides,
  };
}

test("rich tldraw cards preserve text and styled mention metadata", () => {
  const [card] = buildCanvasCardModels({
    nodes: [
      node({
        sub: "A sufficiently descriptive body",
        mentions: [
          { label: "review", port: "green" },
          { label: "context", port: "blue" },
        ],
      }),
    ],
    links: [],
    nodePositions: { "node-a": { x: 12, y: 24 } },
    nodeSizes: { "node-a": 300 },
    colors: {
      blue: "#4493f8",
      green: "#3fb950",
      red: "#f85149",
    },
    advanced: true,
  });

  expect(card).toMatchObject({
    x: "12px",
    y: "24px",
    w: "300px",
    isText: true,
    collapsed: true,
    expanded: false,
    hasMention: true,
    mentions: [
      {
        label: "review",
        fg: "#3fb950",
        bg: "#3fb9501f",
        bd: "#3fb95055",
      },
      {
        label: "context",
        fg: "#4493f8",
        bg: "#4493f81f",
        bd: "#4493f855",
      },
    ],
  });
});

test("rich tldraw cards preserve de-duplicated live source metadata", () => {
  const [card] = buildCanvasCardModels({
    nodes: [
      node({
        kind: "session",
        metadata: {
          contextMode: "live",
          liveSourceInstanceIds: ["notion-main", "notion-main", "linear-main"],
        },
      }),
    ],
    links: [],
    nodePositions: {},
    nodeSizes: {},
    colors: {
      blue: "#4493f8",
      green: "#3fb950",
      red: "#f85149",
    },
    advanced: false,
  });

  expect(card).toMatchObject({
    isSession: true,
    liveSourceCount: 2,
  });
});

test("visual image cards preserve canonical geometry and use intrinsic sizing as a fallback", () => {
  const [persisted] = buildCanvasCardModels({
    nodes: [
      node({
        type: "image",
        height: 347,
        metadata: { pixelWidth: 1200, pixelHeight: 800 },
      }),
    ],
    links: [],
    nodePositions: {},
    nodeSizes: { "node-a": 520 },
    colors: { blue: "#4493f8", green: "#3fb950", red: "#f85149" },
    advanced: false,
  });
  const [fallback] = buildCanvasCardModels({
    nodes: [
      node({
        type: "image",
        metadata: { pixelWidth: 64, pixelHeight: 64 },
      }),
    ],
    links: [],
    nodePositions: {},
    nodeSizes: {},
    colors: { blue: "#4493f8", green: "#3fb950", red: "#f85149" },
    advanced: false,
  });

  expect(persisted).toMatchObject({ w: "520px", h: "347px", isImage: true });
  expect(fallback).toMatchObject({ w: "320px", h: "320px", isImage: true });
});

test("managed image cards expose the exact effective revision needed for editing", () => {
  const [card] = buildCanvasCardModels({
    nodes: [
      node({
        type: "image",
        primaryDataUrl: "/api/source-revision-resources/resource-pinned/content",
        primaryMediaType: "image/png",
        metadata: {
          sourceItemId: "source-1",
          sourceRevisionId: "revision-current",
          sourceRevisionPolicy: "pinned",
          pinnedSourceRevisionId: "revision-pinned",
          pinnedSourceFileName: "annotated.png",
          pinnedSourceMediaType: "image/png",
          canvasPrimaryResourceId: "resource-pinned",
        },
      }),
    ],
    links: [],
    nodePositions: {},
    nodeSizes: {},
    colors: { blue: "#4493f8", green: "#3fb950", red: "#f85149" },
    advanced: false,
  });

  expect(card).toMatchObject({
    sourceItemId: "source-1",
    sourceRevisionId: "revision-pinned",
    sourceCurrentRevisionId: "revision-current",
    sourceRevisionPolicyValue: "pinned",
    sourcePrimaryResourceId: "resource-pinned",
    sourceFileName: "annotated.png",
    sourceMediaType: "image/png",
  });
});

function memoInputs() {
  return {
    nodes: [node({ sub: "First draft" }), node({ id: "node-b", title: "Node B" })],
    links: [{ from: "node-a", to: "node-b", port: "blue" } as const],
    nodePositions: { "node-a": { x: 1, y: 2 } },
    nodeSizes: { "node-a": 260 },
    colors: { blue: "#4493f8", green: "#3fb950", red: "#f85149" },
    advanced: false,
  };
}

test("tldraw cards carry their own rich-card payload instead of a per-render respread", () => {
  const [card] = buildCanvasCardModels(memoInputs());

  expect(card.richCard).toMatchObject({ id: "node-a", sub: "First draft" });
  // TldrawCanvasView serializes this with JSON.stringify, so the back-pointer
  // must not be a cycle.
  expect(() => JSON.stringify(card)).not.toThrow();
  expect(JSON.parse(JSON.stringify(card)).richCard.richCard).toBeUndefined();
});

test("card models keep their array identity while every input identity holds", () => {
  const cache = createCanvasCardModelCache();
  const inputs = memoInputs();

  const first = buildCanvasCardModels(inputs, cache);
  const second = buildCanvasCardModels({ ...inputs }, cache);

  expect(second).toBe(first);
  expect(second[0]).toBe(first[0]);
});

test("card models are rebuilt when any input identity changes", () => {
  const inputs = memoInputs();
  const rebuiltBy = (override: Partial<ReturnType<typeof memoInputs>>) => {
    const cache = createCanvasCardModelCache();
    const first = buildCanvasCardModels(inputs, cache);
    return buildCanvasCardModels({ ...inputs, ...override }, cache) !== first;
  };

  expect(rebuiltBy({ nodes: [...inputs.nodes] })).toBe(true);
  expect(rebuiltBy({ links: [...inputs.links] })).toBe(true);
  expect(rebuiltBy({ nodePositions: { ...inputs.nodePositions } })).toBe(true);
  expect(rebuiltBy({ nodeSizes: { ...inputs.nodeSizes } })).toBe(true);
  expect(rebuiltBy({ colors: { ...inputs.colors } })).toBe(true);
  expect(rebuiltBy({ advanced: true })).toBe(true);
});

test("card models are rebuilt when a node prompt is edited in place", () => {
  // `updateCanvasNodePrompt` (canvas-controller-actions.ts) rewrites `sub` and
  // `title` on the existing node object and re-renders through a `tick` bump —
  // the array identity never changes, so the memo must not trust it alone.
  const cache = createCanvasCardModelCache();
  const inputs = memoInputs();

  const before = buildCanvasCardModels(inputs, cache);
  inputs.nodes[0].sub = "Edited draft";
  const afterSub = buildCanvasCardModels(inputs, cache);

  expect(afterSub).not.toBe(before);
  expect(afterSub[0].sub).toBe("Edited draft");

  inputs.nodes[0].title = "Image prompt";
  const afterTitle = buildCanvasCardModels(inputs, cache);

  expect(afterTitle).not.toBe(afterSub);
  expect(afterTitle[0].title).toBe("Image prompt");
});

test("caches are per instance so one canvas never serves another's cards", () => {
  const inputs = memoInputs();
  const first = buildCanvasCardModels(inputs, createCanvasCardModelCache());
  const second = buildCanvasCardModels(inputs, createCanvasCardModelCache());

  expect(second).not.toBe(first);
  expect(second).toEqual(first);
});

test("unchanged cards keep their model identity when a sync rebuilds every node", () => {
  // `syncCanvasFromStore` rebuilds the whole `CanvasNode[]` from records on
  // every accepted sync — a status flip on one session is enough — so nothing
  // about the inputs is identical afterwards. The models still have to be:
  // cards read their content off a signal by node id, and a signal read only
  // skips the re-render when the value is reference-identical.
  const cache = createCanvasCardModelCache();

  const first = buildCanvasCardModels(memoInputs(), cache);
  const second = buildCanvasCardModels(memoInputs(), cache);

  expect(second).not.toBe(first);
  expect(second[0]).toBe(first[0]);
  expect(second[1]).toBe(first[1]);
  expect(second[0].richCard).toBe(first[0].richCard);
});

test("model identity survives freshly allocated nested card content", () => {
  const cache = createCanvasCardModelCache();
  const richInputs = () => ({
    ...memoInputs(),
    nodes: [
      node({
        type: "data",
        bars: [0.25, 0.75],
        mentions: [{ label: "review", port: "green" as const }],
        imagePreviewVariants: [
          { dataUrl: "data:image/png;base64,aaa", mediaType: "image/png", maximumDimension: 8 },
        ],
        persistedContent: {
          harnessOutput: {
            schema: "claude.todo-list@1",
            payload: { todos: [{ content: "Write it down", status: "pending" }] },
          },
        },
      }),
    ],
  });

  const firstInputs = richInputs();
  const secondInputs = richInputs();
  const first = buildCanvasCardModels(firstInputs, cache);
  const second = buildCanvasCardModels(secondInputs, cache);

  // Every nested array arrived fresh from the rebuild...
  expect(secondInputs.nodes[0].bars).not.toBe(firstInputs.nodes[0].bars);
  expect(secondInputs.nodes[0].mentions).not.toBe(firstInputs.nodes[0].mentions);
  // ...and the card still kept its model.
  expect(second[0]).toBe(first[0]);
  expect(first[0].harnessOutput).not.toBeNull();
});

test("only the card whose content changed gets a new model", () => {
  const cache = createCanvasCardModelCache();
  const first = buildCanvasCardModels(memoInputs(), cache);

  const renamed = memoInputs();
  renamed.nodes[1].title = "Node B renamed";
  const second = buildCanvasCardModels(renamed, cache);

  expect(second[0]).toBe(first[0]);
  expect(second[1]).not.toBe(first[1]);
  expect(second[1].title).toBe("Node B renamed");
});

test("a card whose link counts changed gets a new model", () => {
  const cache = createCanvasCardModelCache();
  const first = buildCanvasCardModels({ ...memoInputs(), advanced: true }, cache);

  const unlinked = { ...memoInputs(), advanced: true, links: [] };
  const second = buildCanvasCardModels(unlinked, cache);

  expect(second[0]).not.toBe(first[0]);
  expect(second[0].outCount).toBe(0);
  expect(first[0].outCount).toBe(1);
});

test("models for nodes that left the canvas are dropped from the cache", () => {
  // A model embeds the image data URLs, so a cache that only ever grew would
  // pin megabytes per deleted card for the life of the canvas.
  const cache = createCanvasCardModelCache();
  buildCanvasCardModels(memoInputs(), cache);

  expect([...cache.byNode.keys()]).toEqual(["node-a", "node-b"]);

  const trimmed = memoInputs();
  trimmed.nodes = [trimmed.nodes[0]];
  trimmed.links = [];
  buildCanvasCardModels(trimmed, cache);

  expect([...cache.byNode.keys()]).toEqual(["node-a"]);
});
