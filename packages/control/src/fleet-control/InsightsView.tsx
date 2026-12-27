import { Activity, BarChart3, Bot, Clock3, Coins, Database, Layers3, Monitor } from "lucide-react";

import { Badge } from "@astryxdesign/core/Badge";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Grid } from "@astryxdesign/core/Grid";
import { Icon } from "@astryxdesign/core/Icon";
import { Layout, LayoutContent, LayoutHeader } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot, type StatusDotVariant } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import { Divider } from "@astryxdesign/core/Divider";
import {
  ClaudeSubscriptionInsights,
  type ClaudeSubscriptionInsightsModel,
} from "./ClaudeSubscriptionInsights";
import type {
  InsightsBreakdownRow,
  InsightsModel,
  InsightsOption,
  InsightsSessionRow,
  InsightsUsageRecordRow,
} from "./insights-model";

type InsightsViewModel = {
  subscriptionProfiles?: ClaudeSubscriptionInsightsModel;
  insights: InsightsModel;
  onInsightsAdapter: (value: string) => void;
  onInsightsModel: (value: string) => void;
  onInsightsHost: (value: string) => void;
  onInsightsStatus: (value: string) => void;
  onInsightsWindow: (value: string) => void;
  selectInsightsSession: (sessionId: string) => void;
  insightsLoading: boolean;
  insightsError: string | null;
  insightsUsageLoading: boolean;
  insightsUsageError: string | null;
  insightsUsageHasMore: boolean;
  loadMoreInsightsUsage: () => void;
};

const USAGE_ROWS_PAGE_SIZE = 100;

export function renderInsightsView(v: InsightsViewModel) {
  return <InsightsView {...v} />;
}

function InsightsView(v: InsightsViewModel) {
  const insights = v.insights;
  return (
    <Layout
      height="fill"
      header={
        <LayoutHeader hasDivider padding={4}>
          <VStack gap={3}>
            <HStack gap={3} wrap="wrap" vAlign="center">
              <Icon icon={BarChart3} size="lg" color="accent" />
              <VStack gap={0.5}>
                <Heading level={1}>Insights</Heading>
                <Text type="supporting" color="secondary">
                  Subscription limits, observed tokens, and provider-reported session cost
                </Text>
              </VStack>
              <StackItem size="fill" />
              <HStack gap={1.5} vAlign="center">
                <StatusDot
                  variant={insights.costReporting.status === "reported" ? "success" : "neutral"}
                  label={`Cost ${insights.costReporting.status.replaceAll("_", " ")}`}
                />
                <Text type="supporting" color="secondary">
                  Cost {insights.costReporting.status.replaceAll("_", " ")}
                </Text>
              </HStack>
            </HStack>
          </VStack>
        </LayoutHeader>
      }
      content={
        <LayoutContent padding={5} isScrollable>
          <VStack width="100%" maxWidth={1320} gap={6}>
            {v.subscriptionProfiles && (
              <>
                <ClaudeSubscriptionInsights {...v.subscriptionProfiles} />
                <Divider />
                <Heading level={2}>Session usage</Heading>
              </>
            )}
            <HStack gap={2} wrap="wrap" vAlign="end">
              <InsightsSelector
                label="Adapter"
                value={insights.filters.adapter}
                options={insights.options.adapters}
                onChange={v.onInsightsAdapter}
              />
              <InsightsSelector
                label="Model"
                value={insights.filters.model}
                options={insights.options.models}
                onChange={v.onInsightsModel}
              />
              <InsightsSelector
                label="Machine"
                value={insights.filters.hostId}
                options={insights.options.hosts}
                onChange={v.onInsightsHost}
              />
              <InsightsSelector
                label="Status"
                value={insights.filters.status}
                options={insights.options.statuses}
                onChange={v.onInsightsStatus}
              />
              <InsightsSelector
                label="Window"
                value={insights.filters.window}
                options={insights.options.windows}
                onChange={v.onInsightsWindow}
              />
            </HStack>
            <InsightsFeedback v={v} />

            <Grid columns={{ minWidth: 220, max: 4, repeat: "fit" }} gap={4}>
              <InsightMetric label="Inclusive tokens" value={fmtInt(insights.totals.totalTokens)} />
              <InsightMetric
                label="Direct tokens"
                value={fmtInt(insights.directTotals.totalTokens)}
              />
              {insights.hasChildUsage && (
                <InsightMetric
                  label="Child workflow"
                  value={fmtInt(insights.childTotals.totalTokens)}
                />
              )}
              <InsightMetric label="Input" value={fmtInt(insights.totals.inputTokens)} />
              <InsightMetric
                label="Cache read"
                value={fmtInt(insights.totals.cacheReadInputTokens)}
              />
              <InsightMetric label="Output" value={fmtInt(insights.totals.outputTokens)} />
              <InsightMetric
                label="Reported cost"
                value={insights.hasCost ? fmtUsd(insights.totals.totalCostUsd) : "Not reported"}
                detail={insights.costReporting.detail}
                status={insights.hasCost ? "success" : "neutral"}
              />
            </Grid>

            <Grid columns={{ minWidth: 260, max: 3, repeat: "fit" }} gap={5}>
              <BreakdownPanel title="Adapters" icon={Bot} rows={insights.adapterRows} />
              <BreakdownPanel title="Models" icon={Layers3} rows={insights.modelRows} />
              <BreakdownPanel title="Machines" icon={Monitor} rows={insights.hostRows} />
            </Grid>

            <Grid columns={{ minWidth: 430, max: 2, repeat: "fit" }} gap={6}>
              <SessionList insights={insights} selectSession={v.selectInsightsSession} />
              <DrilldownPanel
                insights={insights}
                hasMore={v.insightsUsageHasMore}
                loading={v.insightsUsageLoading}
                error={v.insightsUsageError}
                loadMore={v.loadMoreInsightsUsage}
              />
            </Grid>
          </VStack>
        </LayoutContent>
      }
    />
  );
}

function InsightsSelector({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: InsightsOption[];
  onChange: (value: string) => void;
}) {
  return (
    <Selector
      label={label}
      value={value}
      options={options.map((option) => ({ value: option.id, label: option.label }))}
      onChange={onChange}
      width={170}
      size="sm"
    />
  );
}

function InsightsFeedback({ v }: { v: InsightsViewModel }) {
  const insights = v.insights;
  if (v.insightsError) {
    return (
      <StatusNotice
        source="Insights"
        status="error"
        title="Insights failed to load"
        description={v.insightsError}
      />
    );
  }
  if (v.insightsLoading) {
    return (
      <StatusNotice
        source="Insights"
        status="info"
        title="Refreshing usage summaries"
        description="Loading server-side usage totals and breakdowns."
      />
    );
  }
  if (insights.partial) {
    return (
      <StatusNotice
        source="Insights"
        status="warning"
        title="Partial fleet result"
        description={insights.failureMessages.join(" · ")}
      />
    );
  }
  if (insights.sessionsTruncated) {
    return (
      <StatusNotice
        source="Insights"
        status="info"
        title="Showing the 200 highest-usage sessions"
        description="Use the filters to narrow the result."
      />
    );
  }
  return null;
}

function InsightMetric({
  label,
  value,
  detail,
  status,
}: {
  label: string;
  value: string;
  detail?: string;
  status?: StatusDotVariant;
}) {
  return (
    <VStack gap={1}>
      <Text type="display-3" hasTabularNumbers maxLines={1}>
        {value}
      </Text>
      <HStack gap={1} vAlign="center">
        {status && <StatusDot variant={status} label={label} />}
        <Text type="supporting" color="secondary">
          {label}
        </Text>
      </HStack>
      {detail && (
        <Text type="supporting" color="disabled" maxLines={2}>
          {detail}
        </Text>
      )}
    </VStack>
  );
}

function BreakdownPanel({
  title,
  icon,
  rows,
}: {
  title: string;
  icon: typeof Bot;
  rows: InsightsBreakdownRow[];
}) {
  return (
    <VStack gap={3}>
      <HStack gap={1.5} vAlign="center">
        <Icon icon={icon} size="sm" color="secondary" />
        <Heading level={3}>{title}</Heading>
        <Badge label={String(rows.length)} />
      </HStack>
      {rows.length ? (
        <VStack gap={3}>
          {rows.map((row) => (
            <VStack key={row.id} gap={1}>
              <HStack gap={2} vAlign="center">
                <Text type="body" weight="medium" maxLines={1}>
                  {row.label}
                </Text>
                <StackItem size="fill" />
                <Text type="supporting" color="secondary" hasTabularNumbers>
                  {fmtInt(row.totalTokens)}
                  {row.costRecords > 0 ? ` · ${fmtUsd(row.totalCostUsd)}` : ""}
                </Text>
              </HStack>
              <ProgressBar
                label={`${row.label} usage share`}
                value={Math.max(2, Math.round(row.share * 100))}
                isLabelHidden
                variant="accent"
              />
            </VStack>
          ))}
        </VStack>
      ) : (
        <EmptyState
          isCompact
          title="No usage data"
          description={`No ${title.toLowerCase()} match the current filters.`}
        />
      )}
    </VStack>
  );
}

function SessionList({
  insights,
  selectSession,
}: {
  insights: InsightsModel;
  selectSession: (sessionId: string) => void;
}) {
  return (
    <VStack gap={3}>
      <HStack gap={1.5} vAlign="center">
        <Icon icon={Activity} size="sm" color="secondary" />
        <Heading level={2}>Sessions</Heading>
        <Badge label={String(insights.sessionRows.length)} />
      </HStack>
      {insights.sessionRows.length ? (
        <List hasDividers density="balanced" header="Usage by session">
          {insights.sessionRows.map((row) => (
            <SessionRow key={row.id} row={row} selectSession={selectSession} />
          ))}
        </List>
      ) : (
        <EmptyState
          isCompact
          title="No matching sessions"
          description="No usage records match the current filters."
        />
      )}
    </VStack>
  );
}

function SessionRow({
  row,
  selectSession,
}: {
  row: InsightsSessionRow;
  selectSession: (sessionId: string) => void;
}) {
  return (
    <ListItem
      isSelected={row.selected}
      onClick={() => selectSession(row.id)}
      startContent={<StatusDot variant={sessionStatusVariant(row.status)} label={row.status} />}
      label={
        <Text type="body" weight="medium" maxLines={1}>
          {row.title}
        </Text>
      }
      description={
        <VStack gap={0.5}>
          <Text type="supporting" color="secondary" maxLines={1}>
            {row.adapter} · {row.host}
          </Text>
          <Text type="supporting" color="disabled">
            {row.status.replaceAll("_", " ")} · {row.records.toLocaleString()} records
          </Text>
        </VStack>
      }
      endContent={
        <VStack gap={0.5} hAlign="end">
          <Text type="body" weight="semibold" hasTabularNumbers>
            {fmtInt(row.totalTokens)}
          </Text>
          <Text type="supporting" color="secondary" hasTabularNumbers>
            {row.costRecords > 0 ? fmtUsd(row.totalCostUsd) : "Cost —"}
          </Text>
        </VStack>
      }
    />
  );
}

function DrilldownPanel({
  insights,
  hasMore,
  loading,
  error,
  loadMore,
}: {
  insights: InsightsModel;
  hasMore: boolean;
  loading: boolean;
  error: string | null;
  loadMore: () => void;
}) {
  const selected = insights.selectedSession;
  const visibleRows = insights.selectedUsageRows;
  const remainingRows = Math.max(0, (selected?.records ?? 0) - visibleRows.length);
  return (
    <VStack gap={3}>
      <HStack gap={2} wrap="wrap" vAlign="center">
        <Icon icon={Database} size="sm" color="secondary" />
        <VStack gap={0.5}>
          <Heading level={2}>{selected?.title ?? "Usage detail"}</Heading>
          <Text type="supporting" color="secondary">
            {selected
              ? `${selected.records.toLocaleString()} records · ${fmtInt(selected.totalTokens)} inclusive${selected.childTokens > 0 ? ` · ${fmtInt(selected.directTokens)} direct + ${fmtInt(selected.childTokens)} child` : ""}`
              : "Select a session to inspect turns and runs"}
          </Text>
        </VStack>
        <StackItem size="fill" />
        {selected && selected.costRecords > 0 ? (
          <Token
            label={fmtUsd(selected.totalCostUsd)}
            color="green"
            icon={<Icon icon={Coins} size="sm" />}
          />
        ) : (
          <Text type="supporting" color="secondary">
            {insights.costReporting.status === "not_reported"
              ? "Cost not reported"
              : "Reported cost —"}
          </Text>
        )}
      </HStack>

      {visibleRows.length ? (
        <VStack gap={2}>
          <List hasDividers density="compact" header="Usage records">
            {visibleRows.map((row) => (
              <UsageRow key={row.id} row={row} />
            ))}
          </List>
          {hasMore && (
            <Button
              label={
                loading
                  ? "Loading…"
                  : `Load ${Math.min(USAGE_ROWS_PAGE_SIZE, remainingRows || USAGE_ROWS_PAGE_SIZE).toLocaleString()} more${remainingRows ? ` · ${remainingRows.toLocaleString()} remaining` : ""}`
              }
              variant="ghost"
              isLoading={loading}
              isDisabled={loading}
              onClick={loadMore}
              width="100%"
            />
          )}
          {error && (
            <StatusNotice
              source="Insights"
              status="error"
              title="Usage rows failed to load"
              description={error}
            />
          )}
        </VStack>
      ) : (
        <EmptyState
          isCompact
          icon={<Icon icon={Clock3} size="lg" color="secondary" />}
          title={loading ? "Loading usage records" : "No usage detail"}
          description="Select a session with usage records to inspect its turns and runs."
        />
      )}
    </VStack>
  );
}

function UsageRow({ row }: { row: InsightsUsageRecordRow }) {
  const metadata = [
    formatTime(row.timestamp),
    row.durationMs ? `${Math.round(row.durationMs / 1000)}s` : "",
    row.numTurns ? `${row.numTurns} turns` : "",
    row.serviceTier ?? "",
    row.model ?? "",
    row.workflowName ? `workflow ${row.workflowName}` : "",
    row.workflowRunId && !row.workflowName ? `workflow ${row.workflowRunId}` : "",
    row.childAgentType ?? "",
    row.childSessionId ?? "",
  ].filter(Boolean);
  return (
    <ListItem
      startContent={
        <StatusDot
          variant={row.usageRelation === "child" ? "accent" : "neutral"}
          label={row.usageRelation}
        />
      }
      label={`${row.scope} · ${sourceLabel(row.source)}${row.usageRelation === "child" ? " · child" : ""}`}
      description={
        <VStack gap={0.5}>
          <Text type="supporting" color="secondary">
            In {fmtInt(row.inputTokens)} · cache{" "}
            {fmtInt(row.cacheReadInputTokens + row.cacheCreationInputTokens)} · out{" "}
            {fmtInt(row.outputTokens)} · reason {fmtInt(row.reasoningOutputTokens)}
          </Text>
          <Text type="supporting" color="disabled" maxLines={2}>
            {metadata.join(" · ")}
          </Text>
        </VStack>
      }
      endContent={
        <VStack gap={0.5} hAlign="end">
          <Text type="body" weight="semibold" hasTabularNumbers>
            {fmtInt(row.totalTokens)}
          </Text>
          {row.totalCostUsd !== undefined && (
            <Text type="supporting" color="secondary" hasTabularNumbers>
              {fmtUsd(row.totalCostUsd)}
            </Text>
          )}
        </VStack>
      }
    />
  );
}

export function visibleInsightsUsageRows(rows: InsightsUsageRecordRow[], visibleRowCount: number) {
  return rows.slice(0, Math.max(0, visibleRowCount));
}

function sessionStatusVariant(status: string): StatusDotVariant {
  if (status === "running" || status === "progress") return "accent";
  if (status === "failed" || status === "down") return "error";
  if (status.includes("review") || status.includes("input")) return "warning";
  if (status === "completed") return "success";
  return "neutral";
}

function sourceLabel(source: string) {
  if (source === "codex-cli-json") return "Codex";
  if (source === "claude-code-transcript") return "Claude";
  return source;
}

function fmtInt(value: number) {
  return Math.round(value).toLocaleString();
}

function fmtUsd(value: number) {
  return `$${value.toFixed(4)}`;
}

function formatTime(value: string) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  return date.toLocaleString();
}
