import type { WorkEvidence as Evidence } from "@agent-canvas/shared";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Link } from "@astryxdesign/core/Link";
import { VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";

function Source({ id, at, href }: { id: string; at: string; href: string }) {
  return (
    <Text type="supporting">
      <Link href={href}>Source {id}</Link> · {new Date(at).toLocaleString()}
    </Text>
  );
}

export function WorkEvidence({ evidence }: { evidence: Evidence }) {
  return (
    <VStack gap={4}>
      <VStack gap={2}>
        <Heading level={3}>Completion and verification</Heading>
        <Text>{evidence.verification.explanation}</Text>
      </VStack>
      {evidence.reports.items.length > 1 && (
        <Collapsible trigger="Earlier worker reports" defaultIsOpen={false}>
          <VStack gap={3}>
            {evidence.reports.items.slice(1).map((report) => (
              <VStack key={report.id} gap={1}>
                <Text>{report.excerpt || "Empty stored report."}</Text>
                <Source id={report.id} at={report.createdAt} href={report.href} />
                <Text type="supporting">
                  Worker {report.sessionId} · Turn {report.turnId} · Run {report.runId}
                </Text>
                {report.truncated && (
                  <Text type="supporting">Worker report excerpt is truncated.</Text>
                )}
              </VStack>
            ))}
            {evidence.reports.truncated && (
              <Text type="supporting">
                Showing the latest 5 worker reports including the report above. Open a source for
                older reports.
              </Text>
            )}
          </VStack>
        </Collapsible>
      )}
      <VStack gap={2}>
        <Heading level={3}>Recorded references</Heading>
        <Text type="supporting">{evidence.references.explanation}</Text>
        {evidence.references.items.length === 0 && (
          <Text>No stored test or artifact references.</Text>
        )}
        {evidence.references.items.map((reference) => (
          <VStack key={reference.id} gap={1}>
            <Text>
              {reference.title} · {reference.kind.replaceAll("_", " ")}
            </Text>
            <Text type="supporting">{reference.contentRef}</Text>
            <Source id={reference.id} at={reference.createdAt} href={reference.href} />
            {reference.truncated && <Text type="supporting">Reference text is truncated.</Text>}
          </VStack>
        ))}
        {evidence.references.truncated && (
          <Text type="supporting">Showing the latest 5 output references.</Text>
        )}
      </VStack>
      <Collapsible trigger="Stored usage" defaultIsOpen={false}>
        <VStack gap={3}>
          <Text type="supporting">{evidence.usage.explanation}</Text>
          {evidence.usage.items.length === 0 && <Text>No stored usage records.</Text>}
          {evidence.usage.items.map((usage) => (
            <VStack key={usage.id} gap={1}>
              <Text>
                {usage.totalTokens} tokens · Cost{" "}
                {usage.totalCostUsd === null ? "unknown" : `USD ${usage.totalCostUsd}`}
              </Text>
              <Text type="supporting">
                Scope {usage.scope} · {usage.relation} · {usage.source}
              </Text>
              <Source id={usage.id} at={usage.timestamp} href={usage.href} />
            </VStack>
          ))}
          {evidence.usage.truncated && (
            <Text type="supporting">
              Showing the latest 5 usage records. Open a source for more.
            </Text>
          )}
        </VStack>
      </Collapsible>
    </VStack>
  );
}
