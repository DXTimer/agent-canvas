import { ArrowUpRight, Pencil } from "lucide-react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { List, ListItem } from "@astryxdesign/core/List";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";

/* eslint-disable @typescript-eslint/no-explicit-any */

export function CanvasSourceDetail({ detail: d }: { detail: any }) {
  if (!d.isSource) return null;
  return (
    <VStack gap={3}>
      <HStack gap={2} vAlign="center" wrap="wrap">
        <StatusDot variant="accent" label="Pinned source" />
        <Heading level={3}>Pinned source</Heading>
        <StackItem size="fill" />
        <Token label={`Revision ${d.source.revisionLabel}`} color="gray" size="sm" />
      </HStack>

      <Selector
        label="Revision behavior"
        value={d.source.revisionPolicy}
        options={[
          { value: "follow_current", label: "Follow current" },
          { value: "pinned", label: "Pin this revision" },
        ]}
        onChange={d.source.onRevisionPolicyChange}
        width="100%"
      />

      {d.source.newerRevisionAvailable && (
        <Banner
          status="warning"
          title="Newer revision available"
          description="This presentation remains pinned until you change its revision behavior."
        />
      )}

      <List hasDividers density="compact" header="Source metadata">
        {d.source.rows.map((row: { label: string; value: string }) => (
          <ListItem key={row.label} label={row.label} description={row.value} />
        ))}
      </List>

      <HStack gap={2} vAlign="center" wrap="wrap">
        <Text type="supporting" color="secondary">
          Exact revisions materialize read-only when a session starts.
        </Text>
        <StackItem size="fill" />
        {d.source.externalUrl && (
          <Button
            label="Original"
            href={d.source.externalUrl}
            target="_blank"
            rel="noreferrer"
            variant="ghost"
            size="sm"
            endContent={<Icon icon={ArrowUpRight} size="sm" />}
          />
        )}
        {d.source.onImageEdit && (
          <Button
            label="Edit image"
            variant="secondary"
            size="sm"
            icon={<Icon icon={Pencil} size="sm" />}
            onClick={d.source.onImageEdit}
          />
        )}
      </HStack>
    </VStack>
  );
}
