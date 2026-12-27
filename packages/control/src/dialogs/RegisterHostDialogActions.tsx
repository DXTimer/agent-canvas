import { Button } from "@astryxdesign/core/Button";
import { HStack, StackItem } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";

/* eslint-disable @typescript-eslint/no-explicit-any */

export function RegisterHostDialogActions({ v }: { v: any }) {
  return (
    <HStack gap={2} wrap="wrap" vAlign="center">
      {v.showRegisterTest && (
        <Button
          label="Test connection"
          variant="secondary"
          isLoading={v.registerTesting}
          isDisabled={Boolean(v.registerBusy)}
          onClick={v.testRegister}
        />
      )}
      {v.rTest && (
        <HStack gap={1} vAlign="center">
          <StatusDot variant="accent" label="test result" />
          <Text type="supporting" color="secondary">
            {v.rTest}
          </Text>
        </HStack>
      )}
      <StackItem size="fill" />
      <Button
        label="Cancel"
        variant="ghost"
        isDisabled={Boolean(v.registerBusy)}
        onClick={v.closeRegister}
      />
      <Button
        label={v.submitRegisterLabel}
        variant="primary"
        isLoading={v.registerSubmitting}
        isDisabled={Boolean(v.registerBusy)}
        onClick={v.submitRegister}
      />
    </HStack>
  );
}
