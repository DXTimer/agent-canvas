import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { Button } from "@astryxdesign/core/Button";
import { VStack } from "@astryxdesign/core/Stack";
import type { LibraryMcpDefinition } from "@agent-canvas/shared";
import { McpEditorFields } from "./McpEditorFields";
import { SecretCatalogBrowser } from "../fleet-control/SecretCatalogBrowser";
import { renderLibraryMcpDetailView } from "../fleet-control/LibraryMcpDetailView";
import {
  createMcpEditorState,
  mcpDefinitionRequestFromState,
} from "../fleet-control/mcp-editor-state";
import type { State } from "../fleet-control/types";
import "@astryxdesign/theme-neutral/theme.css";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";

function Fixture() {
  const [definition, setDefinition] = useState<LibraryMcpDefinition>({
    id: "linear-server",
    name: "linear-server",
    desc: "Imported Linear MCP",
    transport: "http",
    source: "discovered",
    repo: null,
    version: "imported",
    url: "https://mcp.linear.app/mcp/readonly",
    args: [],
    env: ["LINEAR_API_KEY"],
    headers: [],
    templates: {
      claude: JSON.stringify({
        type: "http",
        url: "https://mcp.linear.app/mcp/readonly",
        env: { LINEAR_API_KEY: "{{agent-canvas-secret:claude%3Aenv%3ALINEAR_API_KEY}}" },
      }),
    },
    secretRequirements: [{ id: "claude:env:LINEAR_API_KEY", kind: "env", key: "LINEAR_API_KEY" }],
    secretReferences: {},
    discoveredFrom: [],
    createdAt: "2026-10-16T00:00:00Z",
    updatedAt: "2026-10-16T00:00:00Z",
  });
  const [state, setState] = useState({
    ...createMcpEditorState(""),
    mcpName: "linear",
    mcpTransport: "http",
    mcpUrl: "https://mcp.linear.app/mcp/readonly",
    mcpHeaders: "",
  } as State);
  const [saved, setSaved] = useState("");
  const [catalog, setCatalog] = useState(false);
  if (new URLSearchParams(location.search).has("detail")) {
    const missing = (definition.secretRequirements ?? []).filter(
      (item) => !definition.secretReferences?.[item.id],
    );
    return renderLibraryMcpDetailView({
      detail: {
        id: definition.id,
        definition,
        hasSecretRequirements: true,
        transport: "Remote (HTTP)",
        statusText: "Installed",
        desc: definition.desc,
        runningText: "Not in use",
        coverNote: "On this host",
        nodeRows: [],
        bindingRows: [
          {
            hostId: "local",
            name: "This Mac",
            state: missing.length ? "missing_secrets" : "references_configured",
            missing: missing.map((item) => ({ slotId: item.id, label: item.key })),
          },
        ],
        onReferencesSaved: (library: { mcps: Array<{ definition: LibraryMcpDefinition }> }) =>
          setDefinition(library.mcps[0]!.definition),
        onUseInSession: () => undefined,
      },
    });
  }
  return (
    <VStack padding={4} gap={4} data-testid="mcp-fixture" data-saved-request={saved}>
      <Button label="Show credential catalog" onClick={() => setCatalog(!catalog)} />
      {catalog ? (
        <SecretCatalogBrowser />
      ) : (
        <>
          <McpEditorFields
            st={state}
            showCommand={false}
            setState={(patch) => setState((current) => ({ ...current, ...patch }))}
          />
          <Button
            label="Save MCP"
            onClick={() => setSaved(JSON.stringify(mcpDefinitionRequestFromState(state)))}
          />
        </>
      )}
    </VStack>
  );
}

createRoot(document.getElementById("root")!).render(
  <Theme theme={neutralTheme} mode="light">
    <Fixture />
  </Theme>,
);
