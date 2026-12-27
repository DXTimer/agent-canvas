import type { SessionUsagePageQuery, SessionUsageQuery } from "@agent-canvas/shared";
import type { State } from "./types";

type InsightsController = {
  state: State;
  insightsQueryKey: string;
  store: {
    usageSummary: { sessions: Array<{ id: string }> } | null;
    usagePage: { nextCursor?: string };
    loadUsageSummary(query: SessionUsageQuery): Promise<void>;
    loadUsagePage(query: SessionUsagePageQuery, append?: boolean): Promise<void>;
    resetUsagePage(): void;
  };
  setState(state: Pick<State, "insightsSelectedSessionId">, callback?: () => void): void;
};

export function insightsUsageQuery(state: State, referenceTime = Date.now()): SessionUsageQuery {
  const query: SessionUsageQuery = {};
  if (state.insightsAdapter !== "all") query.adapter = state.insightsAdapter;
  if (state.insightsModel !== "all") query.model = state.insightsModel;
  if (state.insightsHostId !== "all") query.hostId = state.insightsHostId;
  if (state.insightsStatus !== "all") query.status = state.insightsStatus;
  if (state.insightsWindow !== "all") {
    const duration =
      state.insightsWindow === "24h"
        ? 24 * 60 * 60 * 1_000
        : state.insightsWindow === "7d"
          ? 7 * 24 * 60 * 60 * 1_000
          : 30 * 24 * 60 * 60 * 1_000;
    query.from = new Date(referenceTime - duration).toISOString();
  }
  return query;
}

export async function loadInsights(controller: InsightsController) {
  const query = insightsUsageQuery(controller.state);
  const queryKey = JSON.stringify(query);
  controller.insightsQueryKey = queryKey;
  controller.store.resetUsagePage();
  await controller.store.loadUsageSummary(query);
  if (controller.insightsQueryKey !== queryKey) return;

  const summary = controller.store.usageSummary;
  const selectedId = summary?.sessions.some(
    (session) => session.id === controller.state.insightsSelectedSessionId,
  )
    ? controller.state.insightsSelectedSessionId
    : (summary?.sessions[0]?.id ?? "");
  if (selectedId !== controller.state.insightsSelectedSessionId) {
    controller.setState({ insightsSelectedSessionId: selectedId });
    return;
  }
  if (selectedId) await loadInsightsUsagePage(controller, false);
}

export async function loadInsightsUsagePage(controller: InsightsController, append: boolean) {
  const sessionId = controller.state.insightsSelectedSessionId;
  if (!sessionId) {
    controller.store.resetUsagePage();
    return;
  }
  const cursor = append ? controller.store.usagePage.nextCursor : undefined;
  if (append && !cursor) return;
  await controller.store.loadUsagePage(
    {
      ...insightsUsageQuery(controller.state),
      sessionId,
      cursor,
      limit: 100,
    },
    append,
  );
}
