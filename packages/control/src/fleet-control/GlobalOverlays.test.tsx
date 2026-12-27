import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { renderAddProjectDialog } from "../dialogs/AddProjectDialog";
import { renderForkSessionDialog } from "../dialogs/ForkSessionDialog";
import { renderMcpEditorDialog } from "../dialogs/McpEditorDialog";
import { renderRegisterHostDialog } from "../dialogs/RegisterHostDialog";
import { renderCommandPalette } from "./CommandPalette";
import { renderComposerMenu } from "./ComposerMenu";
import { SettingsPage } from "./SettingsPage";
import type { SettingsSectionId } from "./settings-sections";

const noop = () => undefined;
const asyncNoop = async () => undefined;

test("renders every Settings section as a page with its storage scope, without actions", () => {
  const page = (section: SettingsSectionId) =>
    renderToStaticMarkup(
      <SettingsPage
        settings={{
          section,
          select: noop,
          close: noop,
          afterImport: asyncNoop,
          hosts: [],
          providers: {
            adding: false,
            setAdding: noop,
            instances: [],
            onCreate: asyncNoop,
            onUpdate: asyncNoop,
            onDelete: asyncNoop,
          },
        }}
      />,
    );

  const general = page("general");
  expect(general).toContain("Settings sections");
  expect(general).toContain("Color mode");
  expect(general).toContain("Notify me when a session needs me");
  expect(general).toContain("This browser");
  expect(page("composer")).toContain("While an agent is working, Enter should");
  expect(page("voice")).toContain("Reading replies aloud");
  expect(page("terminal")).toContain("Default terminal zoom");
  const providers = page("providers");
  expect(providers).toContain("Providers and profiles");
  expect(providers).toContain("No provider profiles yet");
  expect(providers).toContain("This host");
  expect(page("root")).toContain("Save Maestro settings");
  expect(page("data")).toContain("Encrypted content backup");
  expect(page("workflows")).toContain("Authoring provider");
  expect(general).not.toContain("astryx-dialog");
});

test("renders operational Astryx dialogs without invoking provider or fleet mutations", () => {
  const registerBase = {
    closeRegister: noop,
    registerTitle: "Add machine",
    registerSubtitle: "fleet",
    showRegisterAuth: false,
    showSetupFields: false,
    showPairingToken: false,
    rAddress: "",
    rUser: "",
    rSshPort: "22",
    rDaemonPort: "4127",
    rInstallDir: "",
    rAuth: "key",
    rSecret: "",
    rSecretVisible: false,
    rPairingToken: "",
    rApprovedRoots: "",
    rAllowClaude: true,
    rAllowCodex: true,
    rAllowSourcePublic: true,
    rAllowSourceInternal: false,
    rAllowSourceConfidential: false,
    rAllowSourceRestricted: false,
    rTerminalPermission: true,
    rReadOnly: false,
    rTest: "",
    registerBusy: "",
    registerTesting: false,
    registerSubmitting: false,
    submitRegisterLabel: "Add machine",
    onRAddressValue: noop,
    onRUserValue: noop,
    onRSshPortValue: noop,
    onRDaemonPortValue: noop,
    onRInstallDirValue: noop,
    onRSecretValue: noop,
    onRPairingTokenValue: noop,
    onRApprovedRootsValue: noop,
    setAuthKey: noop,
    setAuthPw: noop,
    toggleRSecretVisible: noop,
    toggleRAllowClaude: noop,
    toggleRAllowCodex: noop,
    toggleRAllowSourcePublic: noop,
    toggleRAllowSourceInternal: noop,
    toggleRAllowSourceConfidential: noop,
    toggleRAllowSourceRestricted: noop,
    toggleRTerminalPermission: noop,
    toggleRReadOnly: noop,
    testRegister: noop,
    submitRegister: noop,
  };
  const markup = renderToStaticMarkup(
    <>
      {renderForkSessionDialog({
        fork: {
          title: "Investigate issue",
          adapter: "codex-cli",
          host: "host-local",
          context: "/workspace",
          adapterSessionId: "native-1",
          prompt: "",
          busy: false,
          error: "",
          disabledReason: "",
          canSubmit: true,
          onPromptValue: noop,
          onClose: noop,
          onSubmit: noop,
        },
      })}
      {renderAddProjectDialog({
        closeAddProject: noop,
        apBusy: false,
        apName: "Agent Canvas",
        apRepo: "github.com/example/agent-canvas",
        apSource: "git",
        apSourceHeading: "REPOSITORY",
        apRepoPlaceholder: "github.com/acme/project",
        apMachineHeading: "SET UP NOW ON",
        apSelCount: "starting fresh",
        apSetupHint: "Choose machines to clone this repository onto now.",
        apFooterHint: "repository will be added without a checkout",
        apHasError: false,
        addMachines: [],
        onApNameValue: noop,
        onApRepoValue: noop,
        setSrcGit: noop,
        setSrcLocal: noop,
        submitAddProject: noop,
      })}
      {renderRegisterHostDialog(registerBase)}
      {renderMcpEditorDialog({
        v: {},
        st: {
          mcpEditorMode: "add",
          mcpTransport: "stdio",
          mcpName: "github",
          mcpCommand: "npx server-github",
          mcpUrl: "",
          mcpArgs: "",
          mcpEnv: "",
          mcpScope: "global",
          mcpProjectPath: "",
          mcpError: "",
          mcpBusy: false,
          mcpDeleteConfirm: false,
        },
        closeMcpEditor: noop,
        deleteEditingMcp: noop,
        submitMcpEditor: noop,
        setState: noop,
      })}
    </>,
  );

  expect(markup).toContain("Fork session");
  expect(markup).toContain("Register a repository or folder on disk");
  expect(markup).toContain("Trust policy");
  expect(markup).toContain("How to start it, and what it needs");
  expect(markup).toContain("astryx-text-input");
});

test("renders Astryx command and composer menus with semantic option rows", () => {
  const markup = renderToStaticMarkup(
    <>
      {renderCommandPalette({
        paletteQ: "",
        paletteItems: [
          {
            label: "Settings",
            desc: "open application settings",
            cat: "command",
            glyph: "⚙",
            run: noop,
          },
        ],
        onPaletteQValue: noop,
        closePalette: noop,
      })}
      {renderComposerMenu({
        closeComposerMenu: noop,
        cmenu: {
          position: { start: 20, bottom: 20, width: 240 },
          showSearch: true,
          q: "",
          onQValue: noop,
          placeholder: "Search profiles…",
          emptyText: "no matches",
          items: [
            {
              label: "Codex",
              meta: "codex-cli",
              icon: "■",
              check: "✓",
              disabled: false,
              pick: noop,
            },
          ],
        },
      })}
    </>,
  );

  expect(markup).toContain("Jump to a session, machine, or command");
  expect(markup).toContain("Agent Canvas command palette");
  expect(markup).toContain("Search profiles");
  expect(markup).toContain("Selected");
  expect(markup).toContain("astryx-list");
});
