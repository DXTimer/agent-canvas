import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CanvasSourceDetail } from "./CanvasSourceDetail";

test("exposes managed image editing inside an open source detail panel", () => {
  const markup = renderToStaticMarkup(
    <CanvasSourceDetail
      detail={{
        isSource: true,
        source: {
          revisionLabel: "abcd1234",
          revisionPolicy: "follow_current",
          newerRevisionAvailable: false,
          onRevisionPolicyChange() {},
          onImageEdit() {},
          rows: [],
        },
      }}
    />,
  );
  expect(markup).toContain("Edit image");
});

test("does not advertise editing for connector-managed source details", () => {
  const markup = renderToStaticMarkup(
    <CanvasSourceDetail
      detail={{
        isSource: true,
        source: {
          revisionLabel: "abcd1234",
          revisionPolicy: "follow_current",
          newerRevisionAvailable: false,
          onRevisionPolicyChange() {},
          rows: [],
        },
      }}
    />,
  );
  expect(markup).not.toContain("Edit image");
});
