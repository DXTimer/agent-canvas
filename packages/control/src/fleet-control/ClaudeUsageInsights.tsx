import React from "react";
import type { ClaudeObservation, ClaudeProfileQuota } from "@agent-canvas/shared";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Grid } from "@astryxdesign/core/Grid";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import { profileFailureMessage } from "./claude-profile-ui-model";
import { checkedAgo, claudeUsagePresentation, usagePercent } from "./claude-usage-ui-model";

const timestamp = (value: string) => new Date(value).toLocaleString();

/** Presentation only. Reads and provider refreshes belong to the parent adapter. */
export function ClaudeUsageInsights({
  quota,
  now,
  compact = false,
}: {
  quota: ClaudeObservation<ClaudeProfileQuota>;
  now: number;
  compact?: boolean;
}) {
  const usage = claudeUsagePresentation(quota, now);
  const observation = usage.observation;
  const measured = observation.state === "current" || observation.state === "stale";
  const contents = (
    <VStack gap={2} aria-label="Claude subscription usage">
      {!compact && (
        <HStack gap={2} vAlign="center" wrap="wrap" hAlign="between">
          <Text type="label">Subscription usage</Text>
          <Token
            size="sm"
            color={
              !usage.fresh || !usage.limiting
                ? "gray"
                : usage.limiting?.severity === "exhausted"
                  ? "red"
                  : usage.limiting?.severity === "near_limit"
                    ? "orange"
                    : "green"
            }
            label={
              !usage.fresh
                ? measured
                  ? "Stale"
                  : observation.state === "unavailable"
                    ? "Unavailable"
                    : "Unknown"
                : usage.limiting?.severity === "exhausted"
                  ? "Limit reached"
                  : usage.limiting?.severity === "near_limit"
                    ? "Near limit"
                    : usage.limiting
                      ? "Current"
                      : "Unknown"
            }
          />
        </HStack>
      )}
      {usage.windows.length ? (
        // Existing content region: 3 usage columns at 220px each, then 2/1 as
        // available width shrinks. Account records remain edge-to-edge rows.
        <Grid columns={{ minWidth: 220, max: 3, repeat: "fit" }} gap={4}>
          {usage.windows.map((window, index) => (
            <VStack key={`${window.id}:${index}`} gap={1}>
              <Text type="supporting" color="secondary">
                {window.label}
              </Text>
              <Text type={compact ? "body" : "large"} weight="semibold">
                {window.amount}
              </Text>
              {window.remaining !== null && (
                <ProgressBar
                  label={`${window.label}: ${window.amount}`}
                  isLabelHidden
                  value={window.remaining}
                  variant={
                    !usage.fresh
                      ? "neutral"
                      : window.severity === "exhausted"
                        ? "error"
                        : window.severity === "near_limit"
                          ? "warning"
                          : "accent"
                  }
                  marks={
                    window.guide
                      ? [
                          {
                            value: window.guide.timeLeftPercent,
                            label: `Even-usage guide: ${usagePercent(window.guide.timeLeftPercent)}% of window time left`,
                          },
                        ]
                      : undefined
                  }
                />
              )}
              <HStack gap={2} wrap="wrap" hAlign="between">
                <Text type="supporting" color="secondary">
                  {window.used}
                </Text>
                {window.guide && (
                  <Tooltip content={window.guide.description}>
                    <Text type="supporting" tabIndex={0}>
                      {window.guide.label}
                    </Text>
                  </Tooltip>
                )}
              </HStack>
              <Text type="supporting">{window.reset}</Text>
              {window.resetsAt && (
                <Text type="supporting" color="secondary">
                  {timestamp(window.resetsAt)}
                </Text>
              )}
            </VStack>
          ))}
        </Grid>
      ) : (
        <Text type="supporting" color="secondary">
          {observation.state === "unavailable"
            ? observation.error.code === "unsupported"
              ? "Claude does not report subscription usage for this authentication mode."
              : profileFailureMessage(observation.error)
            : measured
              ? "Claude did not report any usage windows."
              : "Check account to read the usage Claude reports for this login."}
        </Text>
      )}
      {measured && (
        <VStack gap={1}>
          <Tooltip
            content={`Checked ${timestamp(observation.checkedAt)} · valid until ${timestamp(observation.validUntil)}`}
          >
            <Text type="supporting" color="secondary" tabIndex={0}>
              {checkedAgo(observation.checkedAt, now)} ·{" "}
              {usage.fresh ? "Latest reported usage" : "Historical usage; current capacity unknown"}
              {observation.state === "stale" && observation.error
                ? ` · ${profileFailureMessage(observation.error)}`
                : ""}
            </Text>
          </Tooltip>
          {usage.windows.some((window) => window.guide) && !compact && (
            <Text type="supporting" color="secondary">
              Bar = quota left. Marker = time left in the five-hour or weekly window. Even pace is a
              guide, not a forecast.
            </Text>
          )}
        </VStack>
      )}
    </VStack>
  );
  return compact ? (
    <Collapsible
      trigger={`Subscription usage · ${usage.summary}${usage.limiting ? ` · ${usage.limiting.reset}` : ""}`}
      defaultIsOpen={false}
    >
      {contents}
    </Collapsible>
  ) : (
    contents
  );
}
