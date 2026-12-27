import React from "react";
import { HStack, StatusDot, Text } from "@astryxdesign/core";
import type { TimelineEntry } from "../data/session-timeline-model";

export function HookActivityRow({
  entry,
}: {
  entry: Extract<TimelineEntry, { kind: "hook_activity" }>;
}) {
  const running = entry.status === "running";
  const label = `${entry.eventName} hook ${entry.status}`;
  return (
    <HStack gap={2} vAlign="center" paddingBlock={1} wrap="wrap">
      <StatusDot
        label={label}
        variant={
          running
            ? "accent"
            : entry.status === "failed"
              ? "error"
              : entry.status === "completed"
                ? "success"
                : "neutral"
        }
        isPulsing={running}
      />
      <Text type="supporting">
        {label}
        {entry.exitCode !== undefined ? ` (exit ${entry.exitCode})` : ""}
      </Text>
      {running && <Text type="supporting">Waiting for the provider hook to finish.</Text>}
    </HStack>
  );
}
