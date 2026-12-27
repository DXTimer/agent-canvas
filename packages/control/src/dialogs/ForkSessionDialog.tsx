import { GitFork } from "lucide-react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Icon } from "@astryxdesign/core/Icon";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { Token } from "@astryxdesign/core/Token";
import { handleEditorKeyDown } from "../utils/textEditing";

/* eslint-disable @typescript-eslint/no-explicit-any */

export function renderForkSessionDialog(v: any) {
  const fork = v.fork;
  return (
    <Dialog isOpen onOpenChange={(open) => !open && fork.onClose()} width={500} purpose="form">
      <Layout
        height="auto"
        header={
          <DialogHeader
            title="Fork session"
            subtitle={fork.adapter}
            startContent={<Icon icon={GitFork} size="sm" color="accent" />}
            onOpenChange={(open) => !open && fork.onClose()}
          />
        }
        content={
          <LayoutContent padding={4} isScrollable={false}>
            <VStack gap={4}>
              <VStack gap={1}>
                <Text type="label" weight="semibold">
                  Parent session
                </Text>
                <Text type="body" weight="medium">
                  {fork.title}
                </Text>
                <HStack gap={1} wrap="wrap">
                  <Token label={fork.host} color="blue" size="sm" />
                  <Token label={fork.context} size="sm" />
                </HStack>
              </VStack>
              <TextArea
                label="Fork prompt"
                description="Optional first message for the fork."
                value={fork.prompt}
                onChange={fork.onPromptValue}
                onKeyDownCapture={handleEditorKeyDown}
                placeholder="Continue with a different approach…"
                rows={5}
                width="100%"
              />
              {fork.error ? (
                <Banner status="error" title="Fork failed" description={fork.error} />
              ) : fork.disabledReason ? (
                <Banner status="warning" title={fork.disabledReason} />
              ) : (
                <Text type="supporting" color="secondary">
                  Native session {fork.adapterSessionId}
                </Text>
              )}
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter hasDivider padding={3}>
            <HStack gap={2} vAlign="center">
              <StackItem size="fill" />
              <Button
                label="Cancel"
                variant="ghost"
                isDisabled={fork.busy}
                onClick={fork.onClose}
              />
              <Button
                label="Fork"
                variant="primary"
                isLoading={fork.busy}
                isDisabled={!fork.canSubmit}
                onClick={fork.onSubmit}
              />
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}
