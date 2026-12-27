import { Button } from "@astryxdesign/core/Button";
import { HStack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";

/* eslint-disable @typescript-eslint/no-explicit-any */

type McpEditorFooterProps = {
  st: any;
  isEdit: boolean;
  closeMcpEditor: () => void;
  deleteEditingMcp: () => void;
  submitMcpEditor: () => void;
};

export function McpEditorFooter({
  st,
  isEdit,
  closeMcpEditor,
  deleteEditingMcp,
  submitMcpEditor,
}: McpEditorFooterProps) {
  return (
    <HStack gap={2} wrap="wrap" vAlign="center">
      {isEdit && (
        <Button
          label={st.mcpDeleteConfirm ? "Yes, remove it" : "Remove from Library"}
          variant="destructive"
          isDisabled={st.mcpBusy}
          onClick={deleteEditingMcp}
        />
      )}
      <Text type="supporting" color="secondary">
        Saving doesn't install it anywhere.
      </Text>
      <StackItem size="fill" />
      <Button label="Cancel" variant="ghost" isDisabled={st.mcpBusy} onClick={closeMcpEditor} />
      <Button
        label={isEdit ? "Save" : "Add MCP server"}
        variant="primary"
        isLoading={st.mcpBusy}
        isDisabled={st.mcpBusy}
        onClick={submitMcpEditor}
      />
    </HStack>
  );
}
