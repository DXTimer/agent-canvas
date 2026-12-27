import { useState } from "react";
import { Check, Play, X } from "lucide-react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { List, ListItem } from "@astryxdesign/core/List";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";

/* eslint-disable @typescript-eslint/no-explicit-any */

type CanvasDetailAiReviewProps = {
  detail: any;
};

export function CanvasDetailAiReview({ detail: d }: CanvasDetailAiReviewProps) {
  const [networkAccess, setNetworkAccess] = useState(true);
  const [fullAccess, setFullAccess] = useState(false);
  const review = d.askAiReview;
  if (!review) return null;
  const isCodex = review.selectedRuntimeAdapter === "codex-cli";

  return (
    <VStack gap={4}>
      <VStack gap={2}>
        <Heading level={3}>AI context</Heading>
        <Banner
          status="info"
          title={review.objective}
          description={`${review.context.scopeKind} · ${review.context.tokenEstimate} estimated tokens${review.context.workspaceTitle ? ` · ${review.context.workspaceTitle}` : ""}`}
        />
        {review.context.workspaceObjective && (
          <ContextNote label="Objective" value={review.context.workspaceObjective} />
        )}
        {review.context.workspaceInstructions && (
          <ContextNote label="Instructions" value={review.context.workspaceInstructions} />
        )}
        <RowList
          label="Included context"
          items={review.context.included.map((item: any) => ({
            id: item.id,
            label: `${item.inclusion} ${item.kind}: ${item.label}`,
            description: `${item.delivery}${item.preview ? ` · ${item.preview}` : ""}`,
          }))}
        />
        {review.context.relations.length > 0 && (
          <RowList label="Relations seen" items={review.context.relations} />
        )}
        {review.context.excluded.length > 0 && (
          <Text type="supporting" color="secondary">
            Excluded: {review.context.excluded.map((item: any) => item.id).join(", ")}
          </Text>
        )}
      </VStack>

      <Divider />

      <VStack gap={3}>
        <Heading level={3}>Proposals</Heading>
        {review.canRunTask && (
          <VStack gap={3}>
            <HStack gap={2} vAlign="end" wrap="wrap">
              <StackItem size="fill">
                <Selector
                  label="Agent harness provider"
                  value={review.selectedProviderId}
                  options={review.providerOptions.map((option: any) => ({
                    value: option.id,
                    label: option.label,
                  }))}
                  onChange={review.onSelectProvider}
                  width="100%"
                />
              </StackItem>
              <Button
                label={review.runTaskLabel}
                variant="primary"
                icon={<Icon icon={Play} size="sm" />}
                onClick={() =>
                  review.onRunTask({
                    networkAccess: isCodex && networkAccess && !fullAccess ? true : undefined,
                    bypassPermissions: fullAccess || undefined,
                  })
                }
              />
            </HStack>
            <HStack gap={3} vAlign="center" wrap="wrap">
              {isCodex && (
                <CheckboxInput
                  label="Allow network"
                  value={networkAccess && !fullAccess}
                  isDisabled={fullAccess}
                  onChange={setNetworkAccess}
                />
              )}
              <CheckboxInput label="Run unsandboxed" value={fullAccess} onChange={setFullAccess} />
            </HStack>
            {fullAccess && (
              <Banner
                status="warning"
                title="Full host access"
                description="Approvals are disabled. Use this only for trusted local context."
              />
            )}
          </VStack>
        )}
        {review.proposals.length === 0 ? (
          <EmptyState isCompact title={emptyProposalLabel(review)} />
        ) : (
          <VStack gap={3}>
            {review.proposals.map((proposal: any) => (
              <ProposalRow key={proposal.id} proposal={proposal} />
            ))}
          </VStack>
        )}
      </VStack>
    </VStack>
  );
}

function emptyProposalLabel(review: any) {
  if (review.canRunTask) return "Run the harness agent to request a proposal";
  if (review.taskStatus === "running") return "Harness session running; no verified proposal yet";
  if (review.taskStatus === "needs_attention")
    return "Harness output needs attention; no graph changes were accepted";
  if (review.taskStatus === "failed") return "Harness run failed; no graph changes proposed";
  return "No verified graph changes proposed";
}

function ContextNote({ label, value }: { label: string; value: string }) {
  return (
    <VStack gap={0.5}>
      <Text type="supporting" weight="semibold">
        {label}
      </Text>
      <Text type="supporting" color="secondary">
        {value}
      </Text>
    </VStack>
  );
}

function RowList({
  label,
  items,
}: {
  label: string;
  items: { id: string; label: string; description?: string }[];
}) {
  if (!items.length) return null;
  return (
    <List hasDividers density="compact" header={label}>
      {items.map((item) => (
        <ListItem key={item.id} label={item.label} description={item.description} />
      ))}
    </List>
  );
}

function ProposalRow({ proposal }: { proposal: any }) {
  return (
    <VStack gap={2}>
      <List density="compact">
        <ListItem
          label={proposal.summary}
          description={`${proposal.objectCount} objects · ${proposal.relationCount} relations`}
          startContent={<Token label={proposal.status} color="blue" size="sm" />}
          endContent={
            <HStack gap={1} vAlign="center">
              <IconButton
                label="Accept proposal"
                tooltip="Accept proposal"
                variant="secondary"
                icon={<Icon icon={Check} size="sm" />}
                isDisabled={proposal.acceptDisabled}
                onClick={proposal.onAccept}
              />
              <IconButton
                label="Reject proposal"
                tooltip="Reject proposal"
                variant="destructive"
                icon={<Icon icon={X} size="sm" />}
                isDisabled={proposal.rejectDisabled}
                onClick={proposal.onReject}
              />
            </HStack>
          }
        />
      </List>
      <RowList label="Object patches" items={proposal.objectPatches} />
      <RowList
        label="Relation patches"
        items={proposal.relationPatches.map((patch: any) => ({
          id: patch.id,
          label: patch.label,
          description: patch.rationale,
        }))}
      />
      <RowList
        label="Patch results"
        items={proposal.patchResults.map((result: any) => ({
          id: result.patchId,
          label: `${result.status}: ${result.patchId}`,
          description: result.reason,
        }))}
      />
    </VStack>
  );
}
