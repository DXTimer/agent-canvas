import { expect, test } from "bun:test";
import { T } from "tldraw";

import {
  CanvasCardShapeUtil,
  canvasCardShapeMigrations,
  canvasCardShapeVersions,
} from "./TldrawCanvasCardShape";

// A card record as v2 wrote it: document fact plus everything derived, styled, or live.
function v2CardProps() {
  return {
    w: 252,
    h: 166,
    nodeId: "node-1",
    title: "Legacy card",
    description: "Legacy description",
    glyph: "◆",
    kindLabel: "Session",
    accent: "#9bc0f0",
    accentSoft: "rgba(68,147,248,.12)",
    tool: "codex",
    toolDot: "#7aa7e0",
    runLabel: "running",
    runFg: "#0a7",
    runBg: "#eff",
    showRunState: true,
    isImage: false,
    presentationFamily: "pdf",
    isVisualFirst: true,
    imageDataUrl: "data:image/png;base64,xx",
    inCount: 2,
    outCount: 3,
    inputColor: "#3fb950",
    hasGreenOutput: true,
    hasBlueOutput: true,
    richJson: '{"isReport":true}',
  } as Record<string, unknown>;
}

const KEPT_PROPS = [
  "description",
  "h",
  "isImage",
  "isVisualFirst",
  "nodeId",
  "presentationFamily",
  "title",
  "w",
];

function propsMigration(id: string) {
  const entry = canvasCardShapeMigrations.sequence.find(
    (candidate) => "id" in candidate && candidate.id === id,
  );
  if (!entry || !("up" in entry)) throw new Error(`No props migration registered for ${id}`);
  return entry;
}

test("the shape's prop validators are exactly the props v3 keeps", () => {
  expect(Object.keys(CanvasCardShapeUtil.props).sort()).toEqual(KEPT_PROPS);
});

test("v3 up drops every per-client prop and leaves the document half untouched", () => {
  const props = v2CardProps();
  propsMigration(canvasCardShapeVersions.PerClientPresentation).up(props);

  expect(Object.keys(props).sort()).toEqual(KEPT_PROPS);
  expect(props).toEqual({
    w: 252,
    h: 166,
    nodeId: "node-1",
    title: "Legacy card",
    description: "Legacy description",
    isImage: false,
    presentationFamily: "pdf",
    isVisualFirst: true,
  });
});

test("v3 up produces props the current shape schema accepts", () => {
  // The store is rebuilt from the CanvasDocument on mount rather than persisted, so a bad
  // migration surfaces as a validation error rather than as data loss. Assert the shape of
  // the thing the validator will actually see.
  const props = v2CardProps();
  propsMigration(canvasCardShapeVersions.PerClientPresentation).up(props);

  expect(() => T.object(CanvasCardShapeUtil.props).validate(props)).not.toThrow();
});

test("v3 down reinstates the full v2 prop set with v2 defaults", () => {
  const props = v2CardProps();
  const migration = propsMigration(canvasCardShapeVersions.PerClientPresentation);
  migration.up(props);
  const down = migration.down;
  if (typeof down !== "function") throw new Error("v3 must ship a real down migration");
  down(props);

  expect(props).toMatchObject({
    glyph: "◆",
    kindLabel: "Note",
    accent: "#d8a9c4",
    accentSoft: "rgba(224,138,167,.12)",
    tool: "agent",
    toolDot: "#667085",
    runLabel: "",
    runFg: "#475467",
    runBg: "#f2f4f7",
    showRunState: false,
    imageDataUrl: "",
    inCount: 0,
    outCount: 0,
    inputColor: "#667085",
    hasGreenOutput: false,
    hasBlueOutput: false,
    richJson: "{}",
  });
});

test("a v2 -> v3 -> v2 round trip restores the v2 key set and every kept value", () => {
  const original = v2CardProps();
  const props = v2CardProps();
  const migration = propsMigration(canvasCardShapeVersions.PerClientPresentation);
  const down = migration.down;
  if (typeof down !== "function") throw new Error("v3 must ship a real down migration");

  migration.up(props);
  down(props);

  // Key set survives: an older peer, or an older tab reading the clipboard, gets a record
  // with every prop its validator requires.
  expect(Object.keys(props).sort()).toEqual(Object.keys(original).sort());
  // The document half round-trips by value. The per-client half cannot — v3 keeps it nowhere
  // in the record — so it comes back as defaults, which the receiving client re-derives from
  // its own daemon connection as soon as the card is on a canvas.
  for (const key of KEPT_PROPS) expect(props[key]).toEqual(original[key]);
  expect(props.runLabel).not.toEqual(original.runLabel);
});
