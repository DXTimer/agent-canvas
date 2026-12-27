import type { ReactNode } from "react";
import type { HostRecord } from "@agent-canvas/shared";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Selector } from "@astryxdesign/core/Selector";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { CredentialBackendPanel } from "./CredentialBackendPanel";
import { DesktopSettings } from "./DesktopSettings";
import { ProviderProfilesSection, type ProviderProfilesModel } from "./ProviderProfilesSection";
import { MaestroSettings } from "../maestro/MaestroSettings";
import { WorkflowSettingsSection } from "./WorkflowSettingsSection";
import { LibrarySettingsSection } from "./LibrarySettingsSection";
import { ConnectionsSettingsSection } from "./ConnectionsSettingsSection";
import { SourceActivitySettings } from "./SourceActivitySettings";
import {
  AppearanceSettings,
  ComposerSettings,
  DataSettings,
  TerminalSettings,
  VoiceSettings,
} from "./SettingsSections";
import type { SettingsSectionId } from "./settings-sections";

export type SettingsPageModel = {
  section: SettingsSectionId | null;
  select: (section: SettingsSectionId) => void;
  close: () => void;
  afterImport: () => Promise<unknown>;
  hosts: HostRecord[];
  providers: ProviderProfilesModel;
};

/** Where a setting is stored, which is also who it follows. */
type Scope = "This browser" | "This host" | "Each host";

type SectionMeta = {
  id: SettingsSectionId;
  label: string;
  title: string;
  description: string;
  scope: Scope;
};

const GROUPS: { title: string; sections: SectionMeta[] }[] = [
  {
    title: "You",
    sections: [
      {
        id: "general",
        label: "General",
        title: "General",
        description: "How Agent Canvas looks, and when it tells you a session needs you.",
        scope: "This browser",
      },
      {
        id: "composer",
        label: "Composer",
        title: "Composer",
        description:
          "How every message box behaves. Model, reasoning and permissions are chosen per message on the composer itself.",
        scope: "This browser",
      },
      {
        id: "voice",
        label: "Voice",
        title: "Reading replies aloud",
        description:
          "Have assistant replies read to you. Individual replies can always be played from the speaker button on each message.",
        scope: "This browser",
      },
      {
        id: "terminal",
        label: "Terminal",
        title: "Terminal",
        description: "The default text size for session terminals.",
        scope: "This browser",
      },
    ],
  },
  {
    title: "Agents",
    sections: [
      {
        id: "providers",
        label: "Providers & profiles",
        title: "Providers and profiles",
        description:
          "Which agent harnesses you can start sessions with, and how each is reached. Pick one per session from the composer.",
        scope: "This host",
      },
      {
        id: "root",
        label: "Maestro",
        title: "Maestro",
        description: "Maestro’s conversation provider and default worker profiles.",
        scope: "This host",
      },
      {
        id: "workflows",
        label: "Workflows",
        title: "Workflows",
        description: "Who drafts workflows with you, and which outside events can start them.",
        scope: "This host",
      },
      {
        id: "library",
        label: "Library",
        title: "Library",
        description:
          "Bring skills and MCP servers in from your hosts. Adding and using them happens in the Library.",
        scope: "Each host",
      },
    ],
  },
  {
    title: "System",
    sections: [
      {
        id: "connections",
        label: "Connections",
        title: "Connections",
        description:
          "The services sources come from, how each one signs in, and what agents may change there.",
        scope: "This host",
      },
      {
        id: "credentials",
        label: "Credentials",
        title: "Credential storage",
        description: "Where each host keeps the secrets its provider connections use.",
        scope: "Each host",
      },
      {
        id: "data",
        label: "Backups & data",
        title: "Backups and data",
        description:
          "Automatic backups, exports and restores. Secrets, host trust and provider credentials are never included.",
        scope: "This host",
      },
    ],
  },
];

const SECTIONS = GROUPS.flatMap((group) => group.sections);

/**
 * Settings as a workspace page rather than a dialog: a section list on the
 * left, one section at a time on the right. Each section says where its
 * settings are stored, because "this browser" preferences silently do not
 * follow you to another machine while host settings do.
 */
export function SettingsPage({
  settings,
  library,
}: {
  settings: SettingsPageModel;
  /** The Library's model, for Settings → Library's imports and scans. */
  library?: unknown;
}) {
  const narrow = useMediaQuery("(max-width: 767px)");
  const current = SECTIONS.find((section) => section.id === settings.section) ?? SECTIONS[0]!;
  const content: Record<SettingsSectionId, ReactNode> = {
    general: (
      <VStack gap={6}>
        <AppearanceSettings />
        <DesktopSettings />
      </VStack>
    ),
    composer: <ComposerSettings />,
    voice: <VoiceSettings />,
    terminal: <TerminalSettings />,
    providers: <ProviderProfilesSection providers={settings.providers} />,
    root: <MaestroSettings />,
    workflows: <WorkflowSettingsSection />,
    library: <LibrarySettingsSection library={library} />,
    connections: <ConnectionsSettingsSection hosts={settings.hosts} />,
    credentials: <CredentialBackendPanel hosts={settings.hosts} />,
    data: (
      <VStack gap={8}>
        <DataSettings afterImport={settings.afterImport} />
        <SourceActivitySettings />
      </VStack>
    ),
  };
  return (
    <HStack height="100%" gap={0} vAlign="stretch" data-settings-page>
      {!narrow && (
        <VStack
          width={240}
          padding={3}
          gap={3}
          style={{
            borderInlineEnd: "1px solid var(--color-border)",
            flexShrink: 0,
            overflowY: "auto",
          }}
          role="navigation"
          aria-label="Settings sections"
        >
          <Heading level={2}>Settings</Heading>
          {GROUPS.map((group) => (
            <List key={group.title} header={group.title} density="compact">
              {group.sections.map((section) => (
                <ListItem
                  key={section.id}
                  label={section.label}
                  isSelected={section.id === current.id}
                  onClick={() => settings.select(section.id)}
                />
              ))}
            </List>
          ))}
        </VStack>
      )}
      <StackItem size="fill" isScrollable>
        <VStack
          padding={narrow ? 4 : 8}
          gap={6}
          style={{ maxWidth: "calc(var(--spacing-12) * 16)", marginInline: "auto" }}
        >
          {narrow && (
            <Selector
              label="Settings section"
              value={current.id}
              options={SECTIONS.map((section) => ({ value: section.id, label: section.label }))}
              onChange={(value) => settings.select(value as SettingsSectionId)}
              width="100%"
            />
          )}
          <VStack gap={1.5}>
            <HStack gap={2} vAlign="center" wrap="wrap">
              <Heading level={1}>{current.title}</Heading>
              <Token
                label={current.scope}
                size="sm"
                description={
                  current.scope === "This browser"
                    ? "Stored in this browser. Other browsers and devices keep their own."
                    : current.scope === "This host"
                      ? "Stored by this host's daemon, for every browser that connects to it."
                      : "Configured separately on each paired host."
                }
              />
            </HStack>
            <Text color="secondary">{current.description}</Text>
          </VStack>
          <div key={current.id}>{content[current.id]}</div>
        </VStack>
      </StackItem>
    </HStack>
  );
}
