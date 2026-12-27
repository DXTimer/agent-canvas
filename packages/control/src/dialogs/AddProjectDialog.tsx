import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Divider } from "@astryxdesign/core/Divider";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";

/* eslint-disable @typescript-eslint/no-explicit-any */

export function renderAddProjectDialog(v: any) {
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => !open && v.closeAddProject()}
      width={600}
      maxHeight="90vh"
      purpose="form"
      aria-busy={v.apBusy}
    >
      <Layout
        height="fill"
        header={
          <DialogHeader
            title="Add project"
            subtitle="Register a repository or folder on disk"
            onOpenChange={(open) => !open && v.closeAddProject()}
          />
        }
        content={
          <LayoutContent padding={4}>
            <VStack gap={5}>
              <TextInput
                label="Project name"
                value={v.apName}
                onChange={v.onApNameValue}
                isDisabled={v.apBusy}
                placeholder="my-project"
                width="100%"
              />
              <VStack gap={2}>
                <SegmentedControl
                  label="Project source"
                  value={v.apSource}
                  onChange={(value) => (value === "git" ? v.setSrcGit() : v.setSrcLocal())}
                >
                  <SegmentedControlItem value="git" label="Git repository" />
                  <SegmentedControlItem value="local" label="Existing folder" />
                </SegmentedControl>
                <TextInput
                  label={v.apSourceHeading === "REPOSITORY" ? "Repository" : "Folder"}
                  value={v.apRepo}
                  onChange={v.onApRepoValue}
                  isDisabled={v.apBusy}
                  placeholder={v.apRepoPlaceholder}
                  width="100%"
                />
                {v.apSource === "local" && <ChooseProjectDirectory onChange={v.onApRepoValue} />}
              </VStack>

              <Divider />

              <VStack gap={3}>
                <HStack gap={2} vAlign="center" wrap="wrap">
                  <Heading level={3}>
                    {v.apMachineHeading === "SET UP NOW ON" ? "Set up now on" : "Also set up on"}
                  </Heading>
                  <Text type="supporting" color="secondary">
                    {v.apSelCount}
                  </Text>
                </HStack>
                <Text type="supporting" color="secondary">
                  {v.apSetupHint}
                </Text>
                {v.addMachines.length ? (
                  <VStack gap={3}>
                    {v.addMachines.map((machine: any, index: number) => (
                      <VStack key={`${machine.name}-${index}`} gap={2}>
                        {index > 0 && <Divider />}
                        <HStack gap={2} vAlign="center">
                          <CheckboxInput
                            label={machine.name}
                            value={machine.selected}
                            isDisabled={v.apBusy}
                            onChange={machine.toggle}
                          />
                          <StatusDot
                            variant={machine.selected ? "accent" : "neutral"}
                            label={machine.selected ? "selected" : "available"}
                          />
                          <Text type="supporting" color="secondary">
                            {machine.os}
                          </Text>
                        </HStack>
                        {machine.selected && (
                          <TextInput
                            label="Checkout path"
                            value={machine.path}
                            onChange={machine.onPathValue}
                            isDisabled={v.apBusy}
                            placeholder={machine.pathPlaceholder}
                            width="100%"
                          />
                        )}
                      </VStack>
                    ))}
                  </VStack>
                ) : (
                  <Banner
                    status="info"
                    title="No additional machines available"
                    description="The project can still be registered without creating another checkout."
                  />
                )}
              </VStack>
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter hasDivider padding={3}>
            <HStack gap={2} vAlign="center">
              <Text type="supporting" color={v.apHasError ? "accent" : "secondary"}>
                {v.apFooterHint}
              </Text>
              <StackItem size="fill" />
              <Button
                label="Cancel"
                variant="ghost"
                isDisabled={v.apBusy}
                onClick={v.closeAddProject}
              />
              <Button
                label="Add project"
                variant="primary"
                isLoading={v.apBusy}
                isDisabled={v.apBusy}
                onClick={v.submitAddProject}
              />
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}
import { ChooseProjectDirectory } from "./ChooseProjectDirectory";
