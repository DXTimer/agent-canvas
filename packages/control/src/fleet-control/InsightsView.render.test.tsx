import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { renderInsightsView } from "./InsightsView";
import { buildInsightsModel } from "./insights-model";

test("renders the Astryx insights workspace without loading usage data", () => {
  const insights = buildInsightsModel({
    usage: [],
    sessions: [],
    hosts: [],
    filters: {
      adapter: "all",
      model: "all",
      hostId: "all",
      status: "all",
      window: "all",
      selectedSessionId: "",
    },
  });
  const markup = renderToStaticMarkup(
    renderInsightsView({
      insights,
      onInsightsAdapter: () => undefined,
      onInsightsModel: () => undefined,
      onInsightsHost: () => undefined,
      onInsightsStatus: () => undefined,
      onInsightsWindow: () => undefined,
      selectInsightsSession: () => undefined,
      insightsLoading: false,
      insightsError: null,
      insightsUsageLoading: false,
      insightsUsageError: null,
      insightsUsageHasMore: false,
      loadMoreInsightsUsage: () => undefined,
    }),
  );

  expect(markup).toContain("Insights");
  expect(markup).toContain("Inclusive tokens");
  expect(markup).toContain("No matching sessions");
  expect(markup).toContain("astryx-selector");
});
