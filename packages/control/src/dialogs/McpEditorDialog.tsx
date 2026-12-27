import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { McpEditorFields } from "./McpEditorFields";
import { McpEditorFooter } from "./McpEditorFooter";

/* eslint-disable @typescript-eslint/no-explicit-any */

type McpEditorDialogProps = {
  v: any;
  st: any;
  closeMcpEditor: () => void;
  deleteEditingMcp: () => void;
  submitMcpEditor: () => void;
  setState: (patch: any) => void;
};

export function renderMcpEditorDialog({
  st,
  closeMcpEditor,
  deleteEditingMcp,
  submitMcpEditor,
  setState,
}: McpEditorDialogProps) {
  const isEdit = st.mcpEditorMode === "edit";
  const showCommand = st.mcpTransport === "stdio";
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => !open && closeMcpEditor()}
      width={600}
      maxHeight="90vh"
      purpose="form"
    >
      <Layout
        height="fill"
        header={
          <DialogHeader
            title={isEdit ? `Edit ${st.mcpName || "MCP server"}` : "Add MCP server"}
            subtitle="How to start it, and what it needs"
            onOpenChange={(open) => !open && closeMcpEditor()}
          />
        }
        content={
          <LayoutContent padding={4}>
            <McpEditorFields st={st} showCommand={showCommand} setState={setState} />
          </LayoutContent>
        }
        footer={
          <LayoutFooter hasDivider padding={3}>
            <McpEditorFooter
              st={st}
              isEdit={isEdit}
              closeMcpEditor={closeMcpEditor}
              deleteEditingMcp={deleteEditingMcp}
              submitMcpEditor={submitMcpEditor}
            />
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}
