import { Banner } from "@astryxdesign/core/Banner";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Selector } from "@astryxdesign/core/Selector";
import { VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { handleEditorKeyDown } from "../utils/textEditing";
import { McpKeyValueRows } from "./McpKeyValueRows";
import { McpEditorAuthentication } from "./McpEditorAuthentication";
import { isLinearMcpUrl } from "../fleet-control/mcp-saved-key-auth";

/* eslint-disable @typescript-eslint/no-explicit-any */

type McpEditorFieldsProps = {
  st: any;
  showCommand: boolean;
  setState: (patch: any) => void;
};

export function McpEditorFields({ st, showCommand, setState }: McpEditorFieldsProps) {
  const linear = !showCommand && isLinearMcpUrl(st.mcpUrl);
  return (
    <VStack gap={4}>
      <TextInput
        label="Name"
        value={st.mcpName}
        onChange={(mcpName) => setState({ mcpName })}
        placeholder="github"
        hasAutoFocus
        width="100%"
      />
      <Selector
        label="How it runs"
        value={st.mcpTransport}
        onChange={(mcpTransport) => setState({ mcpTransport })}
        options={[
          { value: "stdio", label: "Local command" },
          { value: "http", label: "Remote (HTTP)" },
          { value: "sse", label: "Remote (streaming)" },
        ]}
        width="100%"
      />
      <TextInput
        label={showCommand ? "Command" : "URL"}
        value={showCommand ? st.mcpCommand : st.mcpUrl}
        onChange={(value) =>
          showCommand ? setState({ mcpCommand: value }) : setState({ mcpUrl: value })
        }
        placeholder={
          showCommand ? "npx -y @modelcontextprotocol/server-github" : "https://example.com/mcp"
        }
        width="100%"
      />
      {showCommand && (
        <TextArea
          label="Arguments"
          description="One per line."
          value={st.mcpArgs}
          onChange={(mcpArgs) => setState({ mcpArgs })}
          onKeyDownCapture={handleEditorKeyDown}
          placeholder={"--flag\nvalue"}
          rows={3}
          width="100%"
        />
      )}
      {st.mcpTemplateError && (
        <VStack gap={2}>
          <Banner
            status="warning"
            title="This server's settings can't be shown as a form"
            description={st.mcpTemplateError}
          />
          <CheckboxInput
            label="Replace its settings with what's below"
            description="Variables and headers you don't add here are dropped."
            value={Boolean(st.mcpTemplateReplace)}
            onChange={(mcpTemplateReplace: boolean) => setState({ mcpTemplateReplace })}
          />
        </VStack>
      )}
      {linear && (
        <McpEditorAuthentication
          headers={st.mcpHeaders ?? ""}
          env={st.mcpEnv ?? ""}
          references={st.mcpSecretReferences ?? {}}
          onChange={setState}
        />
      )}
      {showCommand ? (
        <McpKeyValueRows
          kind="env"
          label="Environment variables"
          keyPlaceholder="GITHUB_TOKEN"
          value={st.mcpEnv}
          onChange={(mcpEnv) => setState({ mcpEnv })}
          secretReferences={st.mcpSecretReferences ?? {}}
          onReferencesChange={(mcpSecretReferences) => setState({ mcpSecretReferences })}
        />
      ) : (
        <Collapsible trigger={linear ? "Advanced headers" : "Headers"} defaultIsOpen={!linear}>
          <McpKeyValueRows
            kind="header"
            label="Headers"
            keyPlaceholder="Authorization"
            value={st.mcpHeaders ?? ""}
            onChange={(mcpHeaders) => setState({ mcpHeaders })}
            secretReferences={st.mcpSecretReferences ?? {}}
            onReferencesChange={(mcpSecretReferences) => setState({ mcpSecretReferences })}
          />
        </Collapsible>
      )}
      {!linear && (
        <Text type="supporting" color="secondary">
          Choose Secret to search saved credentials and reuse them in every new session. The Library
          stores the key's location; each host reads its value when the server starts.
        </Text>
      )}
      {st.mcpScope === "project" && (
        <TextInput
          label="Project path"
          value={st.mcpProjectPath}
          onChange={(mcpProjectPath) => setState({ mcpProjectPath })}
          placeholder="<repo> if left blank"
          width="100%"
        />
      )}
      {st.mcpError && (
        <Banner status="error" title="The MCP server couldn't be saved" description={st.mcpError} />
      )}
    </VStack>
  );
}
