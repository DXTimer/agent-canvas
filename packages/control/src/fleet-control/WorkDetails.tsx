import { Banner } from "@astryxdesign/core/Banner";
import type { WorkItem } from "@agent-canvas/shared";
import { Button } from "@astryxdesign/core/Button";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Link } from "@astryxdesign/core/Link";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { WorkEvidence } from "./WorkEvidence";
import { WorkAttention } from "./WorkAttention";
import { toWorkVM } from "../data/view-models.work";
import { openSessionInWorkspace } from "./maestro-surface";

function words(value: string | undefined) {
  return value ? value.replaceAll("_", " ") : undefined;
}

/**
 * The details drawer for one piece of work. It reads top-down in the order a
 * person needs it: what it is and whether it wants you, the decision if there
 * is one, what the worker last reported, then a short status list. Evidence,
 * recovery and raw records stay available but collapsed; before, all of them
 * were open at once, along with a "Runtime observation: Unknown" row that
 * never said anything else.
 */
export function WorkDetails({
  item,
  onClose,
  onRefresh,
}: {
  item: WorkItem;
  onClose: () => void;
  onRefresh?: (item: WorkItem) => void;
}) {
  const vm = toWorkVM(item);
  const launches = [
    ...(item.launch ? [item.launch] : []),
    ...item.launches.items.filter((launch) => launch.id !== item.launch?.id),
  ];
  const status: [string, string][] = [
    ["Session", words(item.session?.status) ?? "None recorded"],
    ["Launch", words(launches[0]?.phase) ?? "Not recorded"],
  ];
  return (
    <VStack gap={5} padding={5} style={{ overflowWrap: "anywhere" }} data-root-work-details>
      <VStack gap={2}>
        <HStack hAlign="between" vAlign="center" gap={3}>
          <Text type="supporting" color="secondary">
            {vm.relationshipLabel}
          </Text>
          <Button label="Back to work" size="sm" variant="ghost" onClick={onClose} />
        </HStack>
        <Heading level={2}>{vm.title}</Heading>
        {item.titleTruncated && (
          <Text type="supporting" color="secondary">
            Title shortened.
          </Text>
        )}
        {item.session && (
          <HStack>
            <Button
              label="Open session"
              size="sm"
              variant="secondary"
              onClick={() => openSessionInWorkspace(item.session!.id)}
            />
          </HStack>
        )}
      </VStack>
      {item.contradictions.map((message) => (
        <Banner key={message} status="warning" title="Conflicting records" description={message} />
      ))}

      <WorkAttention key={item.id} item={item} onRefresh={onRefresh} />

      <VStack gap={2}>
        <Heading level={3}>Latest report</Heading>
        {item.latestReport ? (
          <>
            <Text style={{ whiteSpace: "pre-wrap" }}>{item.latestReport.excerpt}</Text>
            <Text type="supporting" color="secondary">
              From the worker, {new Date(item.latestReport.createdAt).toLocaleString()}. Independent
              verification is not recorded here.
              {item.latestReport.truncated ? " Report excerpt is truncated." : ""}
            </Text>
          </>
        ) : (
          <Text color="secondary">No report yet.</Text>
        )}
      </VStack>

      <VStack gap={1}>
        <Heading level={3}>Status</Heading>
        {status.map(([label, value]) => (
          <HStack key={label} gap={3} hAlign="between">
            <Text type="supporting" color="secondary">
              {label}
            </Text>
            <Text type="supporting">{value}</Text>
          </HStack>
        ))}
        {item.session && (
          <Text type="supporting" color="secondary">
            Updated {new Date(item.session.updatedAt).toLocaleString()}
          </Text>
        )}
      </VStack>

      {item.evidence && (
        <Collapsible trigger="Evidence and verification" defaultIsOpen={false}>
          <WorkEvidence evidence={item.evidence} />
        </Collapsible>
      )}
      <Collapsible trigger="Records" defaultIsOpen={false}>
        <VStack gap={1}>
          {vm.missing.map((message) => (
            <Text key={message} type="supporting" color="secondary">
              {message}
            </Text>
          ))}
          {launches.map((launch) => (
            <Text key={launch.id} type="supporting" color="secondary">
              Launch {launch.id} · {words(launch.phase)} ·{" "}
              {new Date(launch.updatedAt).toLocaleString()}
            </Text>
          ))}
          <Text type="supporting" color="secondary">
            Host {item.hostId} · Context {item.contextId}
          </Text>
          <Text type="supporting" color="secondary">
            Retrieved {new Date(item.observedAt).toLocaleString()}. Viewing this does not change
            work ownership.
          </Text>
          {item.links.map((link) => (
            <Link key={link.href} href={link.href} isStandalone>
              {link.label}
            </Link>
          ))}
        </VStack>
      </Collapsible>
    </VStack>
  );
}
