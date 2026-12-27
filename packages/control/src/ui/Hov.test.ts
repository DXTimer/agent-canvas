import { expect, test } from "bun:test";

import { mergeHoverStyle } from "./Hov";

test("hover border colors replace the border shorthand without mixing React style forms", () => {
  expect(
    mergeHoverStyle(
      { border: "1px solid #222229", background: "#101013" },
      { borderColor: "#5a2f2d", background: "#1a1014" },
    ),
  ).toEqual({
    border: "1px solid #5a2f2d",
    background: "#1a1014",
  });
});
