import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { renderSourceBrowserView } from "./SourceBrowserView";

test("renders the source list without invoking external-data actions", () => {
  const markup = renderToStaticMarkup(
    renderSourceBrowserView({ sourceId: "", onSelectSource: () => {}, onOpenSettings: () => {} }),
  );

  expect(markup).toContain("Sources");
  expect(markup).toContain("All sources");
  expect(markup).toContain("No sources yet");
  expect(markup).toContain("astryx-layout");
  // Connections and activity moved to Settings; Sources is one list.
  expect(markup).not.toContain("astryx-tab-list");
  expect(markup).not.toContain("Refresh");
});
