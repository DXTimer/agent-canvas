import { HStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";

export function WorkStatus({
  label,
  isSupporting = false,
}: {
  label: string;
  isSupporting?: boolean;
}) {
  return (
    <HStack gap={2} vAlign="center">
      <StatusDot variant="neutral" label={label} />
      <Text type={isSupporting ? "supporting" : "body"}>{label}</Text>
    </HStack>
  );
}
