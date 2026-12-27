import { expect, test } from "bun:test";
import { apiPath, matchApiRoute } from "./api-routes";
import { CANVAS_ROUTES } from "./api-routes-canvas";

const EXPECTED_CANVAS_ROUTE_LITERALS = [
  ["GET", "/api/canvases"],
  ["POST", "/api/canvases"],
  ["POST", "/api/canvases/:canvasId/compose"],
  ["POST", "/api/canvases/:canvasId/nodes/:nodeId/run"],
  ["POST", "/api/canvases/:canvasId/ask-ai"],
  ["POST", "/api/canvas-agent-tasks/:taskId/run"],
  ["GET", "/api/context-packages/:contextPackageId"],
  ["GET", "/api/canvas-agent-tasks/:taskId"],
  ["POST", "/api/canvases/:canvasId/workspaces"],
  ["POST", "/api/canvases/:canvasId/workspace-members"],
  ["POST", "/api/canvas-proposals/:proposalId/accept"],
  ["POST", "/api/canvas-proposals/:proposalId/reject"],
  ["GET", "/api/canvases/:canvasId/graph"],
  ["GET", "/api/canvases/:canvasId/document"],
  ["POST", "/api/canvases/:canvasId/mutations"],
] as const;

test("CANVAS_ROUTES has exactly the 15 method+path pairs the pre-migration daemon handler matched", () => {
  const actual = Object.values(CANVAS_ROUTES)
    .map((route) => `${route.method} ${route.path}`)
    .sort();
  const expected = EXPECTED_CANVAS_ROUTE_LITERALS.map(
    ([method, path]) => `${method} ${path}`,
  ).sort();
  expect(actual).toEqual(expected);
  expect(Object.keys(CANVAS_ROUTES)).toHaveLength(15);
});

test("apiPath fills path params with encodeURIComponent, matching the old template-literal call sites", () => {
  expect(apiPath(CANVAS_ROUTES.loadCanvasDocument, { canvasId: "c 1" })).toBe(
    "/api/canvases/c%201/document",
  );
  expect(apiPath(CANVAS_ROUTES.runCanvasNode, { canvasId: "c1", nodeId: "n 1" })).toBe(
    "/api/canvases/c1/nodes/n%201/run",
  );
  expect(apiPath(CANVAS_ROUTES.getCanvasContextPackage, { contextPackageId: "pkg 1" })).toBe(
    "/api/context-packages/pkg%201",
  );
});

test("matchApiRoute rejects a method mismatch", () => {
  expect(matchApiRoute(CANVAS_ROUTES.listCanvases, "POST", "/api/canvases")).toBeNull();
});

test("matchApiRoute distinguishes same-shape literal action segments on /api/canvases/:canvasId/*", () => {
  // compose / ask-ai / workspaces / workspace-members / graph / document /
  // mutations are all 4-segment paths under /api/canvases/:canvasId — the
  // literal action segment (not a wildcard) disambiguates them regardless of
  // check order, same as the sessions pilot's stage/preflight parity test.
  expect(
    matchApiRoute(CANVAS_ROUTES.composeCanvasContext, "POST", "/api/canvases/c1/ask-ai"),
  ).toBeNull();
  expect(matchApiRoute(CANVAS_ROUTES.askCanvasAi, "POST", "/api/canvases/c1/ask-ai")).toEqual({
    canvasId: "c1",
  });
});

test("matchApiRoute returns raw, undecoded param values for the 5-segment node-run route", () => {
  expect(
    matchApiRoute(CANVAS_ROUTES.runCanvasNode, "POST", "/api/canvases/c1/nodes/n%201/run"),
  ).toEqual({ canvasId: "c1", nodeId: "n%201" });
});

test("matchApiRoute rejects extra or missing trailing segments", () => {
  expect(matchApiRoute(CANVAS_ROUTES.loadCanvasDocument, "GET", "/api/canvases/c1")).toBeNull();
  expect(
    matchApiRoute(CANVAS_ROUTES.loadCanvasDocument, "GET", "/api/canvases/c1/document/extra"),
  ).toBeNull();
});
