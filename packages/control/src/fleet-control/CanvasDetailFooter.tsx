import { FolderPlus, GitFork, Sparkles } from "lucide-react";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { LayoutFooter } from "@astryxdesign/core/Layout";
import { HStack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";

/* eslint-disable @typescript-eslint/no-explicit-any */

type CanvasDetailFooterProps = {
  detail: any;
  focusMode?: boolean;
};

export function CanvasDetailFooter({ detail: d, focusMode = false }: CanvasDetailFooterProps) {
  return (
    <LayoutFooter hasDivider padding={3}>
      <HStack gap={2} wrap="wrap" vAlign="center">
        <Button
          label={d.startWithContextLabel}
          variant="primary"
          isLoading={d.composeLoading}
          isDisabled={d.startWithContextDisabled}
          onClick={d.onStartWithContext}
        />
        {d.showAskAiFooter && (
          <IconButton
            label="Ask AI"
            tooltip="Ask AI"
            variant="secondary"
            icon={<Icon icon={Sparkles} size="sm" />}
            isDisabled={d.askAiDisabled}
            onClick={d.onAskAi}
          />
        )}
        <IconButton
          label="Add to workspace"
          tooltip={
            d.workspaceFrameTitle
              ? `Add to ${d.workspaceFrameTitle}`
              : "Move node into a workspace frame to add membership"
          }
          variant="secondary"
          icon={<Icon icon={FolderPlus} size="sm" />}
          isDisabled={d.addToWorkspaceDisabled}
          onClick={d.onAddToWorkspace}
        />
        {d.canRunNode && (
          <Button
            label={d.runLabel}
            variant="secondary"
            isDisabled={d.runDisabled}
            onClick={d.onRunNode}
          />
        )}
        {d.canForkSession && (
          <IconButton
            label="Fork session"
            tooltip={d.forkTitle}
            variant="secondary"
            icon={<Icon icon={GitFork} size="sm" />}
            isDisabled={d.forkDisabled}
            onClick={d.onForkSession}
          />
        )}
        <StackItem size="fill" />
        <Text type="supporting" color="secondary">
          {focusMode ? "Esc returns to the side panel" : "Double-click to inspect · Del removes"}
        </Text>
      </HStack>
    </LayoutFooter>
  );
}
