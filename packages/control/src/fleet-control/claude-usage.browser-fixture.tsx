// Presentation acceptance only. These samples are not provider evidence.
import React from "react";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "@astryxdesign/theme-neutral/theme.css";
import { createRoot } from "react-dom/client";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import type { ClaudeObservation, ClaudeProfileQuota } from "@agent-canvas/shared";
import { ClaudeUsageInsights } from "./ClaudeUsageInsights";

const checkedAt = Date.parse("2026-10-14T12:00:00Z");
const iso = (offset: number) => new Date(checkedAt + offset).toISOString();
const quota: ClaudeObservation<ClaudeProfileQuota> = {
  state: "current",
  checkedAt: iso(0),
  validUntil: iso(60_000),
  value: {
    windows: [
      { id: "five_hour", label: "Five hour", usedPercent: 91.5, resetsAt: iso(3_600_000) },
      { id: "seven_day", label: "Seven day", usedPercent: 100, resetsAt: iso(86_400_000) },
      {
        id: "model_scoped:Unreported model",
        label: "Unreported model",
        usedPercent: null,
        resetsAt: null,
      },
    ],
  },
};

function UsagePreview() {
  const [now, setNow] = React.useState(checkedAt);
  const [dark, setDark] = React.useState(false);
  return (
    <Theme theme={neutralTheme} mode={dark ? "dark" : "light"}>
      <VStack padding={5} gap={4}>
        <Heading level={1}>Subscription usage presentation fixture</Heading>
        <Text color="secondary">Sample data for layout and boundary-state checks.</Text>
        <HStack gap={2} wrap="wrap">
          <Button label="Current" onClick={() => setNow(checkedAt)} />
          <Button label="Expire check" onClick={() => setNow(checkedAt + 60_000)} />
          <Button label="Pass reset" onClick={() => setNow(checkedAt + 3_600_000)} />
          <Button label="Toggle theme" onClick={() => setDark(!dark)} />
        </HStack>
        <ClaudeUsageInsights quota={quota} now={now} />
        <Divider />
        <Heading level={2}>Composer</Heading>
        <ClaudeUsageInsights quota={quota} now={now} compact />
        <Divider />
        <Heading level={2}>Account succeeded, usage unavailable</Heading>
        <ClaudeUsageInsights
          quota={{
            state: "unavailable",
            error: { code: "unsupported", operation: "check", message: "private output" },
          }}
          now={now}
        />
      </VStack>
    </Theme>
  );
}

createRoot(document.getElementById("root")!).render(<UsagePreview />);
