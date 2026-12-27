import { useEffect, useMemo, useState } from "react";
import type {
  DataConnectionRecord,
  ExternalDataAuditRecord,
  SourceItemRecord,
} from "@agent-canvas/shared";
import { Grid } from "@astryxdesign/core/Grid";
import { List, ListItem } from "@astryxdesign/core/List";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { externalDataApi, type ExternalDataStats } from "../data/client-external-data";
import { filterAudit, friendlyAuditAction, type SourceStatusTone } from "./source-browser-model";
import { formatBytes, relativeTime, sourceToneVariant } from "./source-ui";

const OUTCOME: Record<ExternalDataAuditRecord["outcome"], string> = {
  succeeded: "Done",
  failed: "Failed",
  denied: "Not allowed",
  cancelled: "Cancelled",
};

/**
 * Settings → Backups & data: how much space sources take, and what happened to
 * them. Both are looked at now and then, never during everyday work.
 */
export function SourceActivitySettings() {
  const [stats, setStats] = useState<ExternalDataStats>();
  const [audit, setAudit] = useState<ExternalDataAuditRecord[]>([]);
  const [sources, setSources] = useState<SourceItemRecord[]>([]);
  const [connections, setConnections] = useState<DataConnectionRecord[]>([]);
  const [outcome, setOutcome] = useState<ExternalDataAuditRecord["outcome"] | "all">("all");
  useEffect(() => {
    void Promise.all([
      externalDataApi.stats(),
      externalDataApi.audit(),
      externalDataApi.sources(),
      externalDataApi.connections(),
    ])
      .then(([nextStats, nextAudit, nextSources, nextConnections]) => {
        setStats(nextStats);
        setAudit(nextAudit);
        setSources(nextSources);
        setConnections(nextConnections);
      })
      .catch(() => undefined);
  }, []);
  const visible = useMemo(() => filterAudit(audit, outcome), [audit, outcome]);
  const saved = stats?.deduplication.savingsBytes ?? 0;
  return (
    <VStack gap={5} data-source-activity>
      <VStack gap={2}>
        <Heading level={3}>Source storage</Heading>
        <Grid columns={{ minWidth: 150, max: 4, repeat: "fit" }} gap={4}>
          <Metric
            label="Sources"
            value={String(sources.filter((s) => s.state !== "deleted").length)}
          />
          <Metric label="Versions kept" value={String(stats?.revisions ?? 0)} />
          <Metric label="Space used" value={formatBytes(stats?.storage.physical.totalBytes ?? 0)} />
          <Metric
            label={stats?.staging.pressure ? "Disk almost full" : "Free disk space"}
            value={formatBytes(stats?.staging.diskHeadroomBytes ?? 0)}
            warning={stats?.staging.pressure}
          />
        </Grid>
        {saved > 0 && (
          <Text type="supporting" color="secondary">
            Identical files are stored once, which saves {formatBytes(saved)}.
          </Text>
        )}
      </VStack>
      <VStack gap={2}>
        <HStack gap={2} vAlign="end">
          <Heading level={3}>Source activity</Heading>
          <StackItem size="fill" />
          <Selector
            label="Show"
            isLabelHidden
            value={outcome}
            options={[
              { value: "all", label: "Everything" },
              { value: "succeeded", label: "Done" },
              { value: "failed", label: "Failed" },
              { value: "denied", label: "Not allowed" },
              { value: "cancelled", label: "Cancelled" },
            ]}
            onChange={(value) => setOutcome(value as typeof outcome)}
            width={170}
          />
        </HStack>
        {visible.length ? (
          <List hasDividers density="compact">
            {visible.map((entry) => {
              const tone: SourceStatusTone =
                entry.outcome === "succeeded"
                  ? "positive"
                  : entry.outcome === "cancelled"
                    ? "neutral"
                    : "danger";
              const subject =
                sources.find((source) => source.id === entry.sourceItemId)?.title ??
                connections.find((connection) => connection.id === entry.connectionId)?.label ??
                (entry.actorKind === "system" ? "Maintenance" : "A source");
              return (
                <ListItem
                  key={entry.id}
                  startContent={
                    <StatusDot variant={sourceToneVariant(tone)} label={OUTCOME[entry.outcome]} />
                  }
                  label={friendlyAuditAction(entry.action)}
                  description={`${subject}${entry.outcome === "succeeded" ? "" : ` · ${OUTCOME[entry.outcome]}`}${
                    entry.bytes !== undefined ? ` · ${formatBytes(entry.bytes)}` : ""
                  }`}
                  endContent={
                    <Text type="supporting" color="secondary">
                      {relativeTime(entry.createdAt)}
                    </Text>
                  }
                />
              );
            })}
          </List>
        ) : (
          <Text type="supporting" color="secondary">
            {audit.length
              ? "Nothing matches this filter."
              : "Nothing yet. Captures, updates and canvas placements show up here."}
          </Text>
        )}
      </VStack>
    </VStack>
  );
}

function Metric({ label, value, warning }: { label: string; value: string; warning?: boolean }) {
  return (
    <VStack gap={0.5}>
      <Text type="display-3" hasTabularNumbers maxLines={1}>
        {value}
      </Text>
      <HStack gap={1} vAlign="center">
        {warning && <StatusDot variant="warning" label={label} />}
        <Text type="supporting" color="secondary">
          {label}
        </Text>
      </HStack>
    </VStack>
  );
}
