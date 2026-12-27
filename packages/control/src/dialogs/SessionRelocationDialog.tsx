import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Divider } from "@astryxdesign/core/Divider";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot, type StatusDotVariant } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Token } from "@astryxdesign/core/Token";

/* eslint-disable @typescript-eslint/no-explicit-any */

export function renderSessionRelocationDialog(v: any) {
  const relocation = v.relocation;
  if (!relocation.open) return null;
  const model = relocation.model;
  const operation = model.operation;
  const phaseVariant: StatusDotVariant = model.retryable
    ? "error"
    : model.active
      ? "accent"
      : "neutral";
  return (
    <Dialog isOpen onOpenChange={(open) => !open && relocation.onClose()} purpose="form">
      <Layout
        height="auto"
        header={
          <DialogHeader
            title="Continue on another host"
            subtitle="Relocation preserves a fenced authoritative owner."
            onOpenChange={(open) => !open && relocation.onClose()}
          />
        }
        content={
          <LayoutContent padding={4} isScrollable>
            <VStack gap={4}>
              <VStack gap={1}>
                <Text type="label" weight="semibold">
                  Current authoritative host
                </Text>
                <HStack gap={2} vAlign="center" wrap="wrap">
                  <StatusDot variant="neutral" label={model.authoritativeHost} />
                  <Token label={model.continuityLabel} color="blue" size="sm" />
                </HStack>
              </VStack>
              <Selector
                label="Target host"
                placeholder="Choose an eligible host"
                value={relocation.targetHostId}
                onChange={(value) => relocation.onTargetHostChange(value ?? "")}
                options={model.hostOptions.map((host: any) => ({
                  value: host.value,
                  label: host.label,
                  disabled: host.disabled,
                  description: host.detail,
                }))}
                description="Only online, paired, writable hosts can begin preflight."
                isDisabled={relocation.busy || model.active}
                disabledMessage={model.unavailableReason}
                width="100%"
              />
              <TextInput
                label="Target workspace path"
                value={relocation.targetWorkspacePath}
                onChange={relocation.onTargetWorkspacePathChange}
                placeholder={relocation.sourceWorkspacePath || "/approved/path/to/workspace"}
                description="Optional. Leave blank to reuse the source path, or enter a different absolute path approved on the target host."
                isOptional
                hasClear
                isDisabled={relocation.busy || model.active}
                width="100%"
              />
              <Banner
                status="warning"
                title="GitHub-backed workspaces only"
                description="The source must have a reachable GitHub origin with tracked history, and the target must be able to clone it with target-local credentials. Unpushed commits and dirty, staged, or untracked files move in the signed relocation capsule."
              />
              {operation && (
                <VStack gap={2}>
                  <Divider />
                  <HStack gap={2} vAlign="center" wrap="wrap">
                    <StatusDot
                      variant={phaseVariant}
                      label={`Relocation ${model.phaseLabel}`}
                      isPulsing={model.active}
                    />
                    <Token label={`Attempt ${operation.attempt + 1}`} color="gray" size="sm" />
                    <Token
                      label={model.routeLabel}
                      color={model.retryable ? "red" : "blue"}
                      size="sm"
                    />
                    {operation.committedAt && (
                      <Token label="Placement committed" color="green" size="sm" />
                    )}
                    {operation.targetWorkspacePath && (
                      <Token label={operation.targetWorkspacePath} color="gray" size="sm" />
                    )}
                  </HStack>
                  <ProgressBar
                    label={`Relocation progress: ${model.phaseLabel}`}
                    value={model.progress}
                    max={7}
                    variant={model.retryable ? "error" : model.active ? "accent" : "success"}
                    isIndeterminate={model.active && !model.retryable}
                    hasValueLabel
                    formatValueLabel={() => model.phaseLabel}
                  />
                  <Text type="supporting" color="secondary">
                    {operation.message}
                  </Text>
                  <Text type="supporting" color="secondary">
                    {model.rollbackLabel}
                  </Text>
                  {model.retryable && (
                    <Banner
                      status="error"
                      title={
                        operation.phase === "committing"
                          ? "Commit needs retry"
                          : "Relocation failed"
                      }
                      description={model.failureDetail || operation.message}
                    />
                  )}
                </VStack>
              )}
              {relocation.error && (
                <Banner
                  status="error"
                  title="Unable to start relocation"
                  description={relocation.error}
                />
              )}
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter hasDivider padding={3}>
            <HStack gap={2} vAlign="center">
              <StackItem size="fill" />
              <Button
                label="Close"
                variant="ghost"
                isDisabled={relocation.busy}
                onClick={relocation.onClose}
              />
              {model.retryable && (
                <Button
                  label="Retry relocation"
                  variant="secondary"
                  isLoading={relocation.busy}
                  onClick={relocation.onRetry}
                />
              )}
              <Button
                label="Start relocation"
                variant="primary"
                isLoading={relocation.busy}
                isDisabled={!model.canStart || !relocation.targetHostId || model.active}
                onClick={relocation.onSubmit}
              />
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}
