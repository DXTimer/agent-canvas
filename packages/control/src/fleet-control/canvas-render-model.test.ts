import { expect, test } from "bun:test";

import { uniqueCanvasOptions } from "./canvas-render-model";

test("canvas selectors de-duplicate repeated store records without changing their identity", () => {
  expect(
    uniqueCanvasOptions([
      { id: "canvas-a", title: "First title" },
      { id: "canvas-b", title: "Canvas B" },
      { id: "canvas-a", title: "Repeated title" },
    ]),
  ).toEqual([
    { id: "canvas-a", title: "Repeated title" },
    { id: "canvas-b", title: "Canvas B" },
  ]);
});
