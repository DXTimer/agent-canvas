import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { ComposerAttachItem } from "./CodingComposer";
import { Blocks, BookOpen, Database, Hash, Plus } from "lucide-react";
import type {
  IntegrationCatalogResponse,
  LibraryAssetRef,
  LiveContextCapabilityOption,
  LiveContextCapabilityRequest,
  RuntimeAdapter,
} from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { ChatComposerDrawer } from "@astryxdesign/core/Chat";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Token } from "@astryxdesign/core/Token";
import { integrationApi } from "../data/client-integrations";
import {
  buildComposerSourceOptions,
  filterComposerSourceOptions,
  sourceHashQuery,
  suggestedComposerSources,
  type ComposerSourceOption,
} from "./composer-source-model";
import {
  filterComposerLibraryOptions,
  type ComposerBundleOption,
  type ComposerLibraryOption,
} from "./composer-library-model";

type ComposerSourcesProps = {
  attachmentTarget?: "session" | "automation";
  hostId?: string;
  runtimeAdapter: RuntimeAdapter;
  prompt: string;
  selected: LiveContextCapabilityRequest[];
  supported: boolean;
  onAttach: (request: LiveContextCapabilityRequest, label: string, replaceHash: boolean) => void;
  onRemove: (integrationInstanceId: string) => void;
  onManage: () => void;
  /** Library MCP definitions this host + harness can run. */
  libraryOptions: ComposerLibraryOption[];
  /** Assets already on the pending overlay, MCPs and skills alike. */
  libraryAttached: LibraryAssetRef[];
  libraryLabel: (item: LibraryAssetRef) => string;
  librarySupported: boolean;
  onAttachLibrary: (assetId: string) => void;
  /** Bundles whose items this harness can run; attaching one attaches all of them. */
  bundleOptions?: ComposerBundleOption[];
  onAttachBundle?: (presetId: string) => void;
  ensureLibrary: () => void;
  onRemoveLibrary: (item: LibraryAssetRef) => void;
  onManageLibrary: () => void;
};

/**
 * Sources used to own a permanently-expanded drawer above the composer — a
 * header, a trigger, and a hint line that cost three rows of the composer's
 * height whether or not a source was ever attached. The catalog, the picker and
 * the hash shortcut now live in this provider, so the two surfaces it feeds can
 * sit where they cost nothing: a single icon button in the footer's action row
 * (`ComposerSourcesTrigger`) and a drawer that only exists once there is
 * something in it (`ComposerSourcesDrawer`).
 */
type ComposerSourcesContextValue = {
  supported: boolean;
  selected: LiveContextCapabilityRequest[];
  optionById: Map<string, ComposerSourceOption>;
  suggestions: ComposerSourceOption[];
  openPicker: () => void;
  pickerOpen: boolean;
  attach: (request: LiveContextCapabilityRequest, label: string) => void;
  onRemove: (integrationInstanceId: string) => void;
  libraryAttached: LibraryAssetRef[];
  libraryLabel: (item: LibraryAssetRef) => string;
  onRemoveLibrary: (item: LibraryAssetRef) => void;
  /** Anything at all to attach — drives the trigger's enabled state. */
  anySupported: boolean;
};

const ComposerSourcesContext = createContext<ComposerSourcesContextValue | null>(null);

function useComposerSources(): ComposerSourcesContextValue {
  const value = useContext(ComposerSourcesContext);
  if (!value) {
    throw new Error("ComposerSources surfaces must render inside <ComposerSourcesProvider>");
  }
  return value;
}

export function ComposerSourcesProvider({
  attachmentTarget = "session",
  hostId,
  runtimeAdapter,
  prompt,
  selected,
  supported,
  onAttach,
  onRemove,
  onManage,
  libraryOptions,
  libraryAttached,
  libraryLabel,
  librarySupported,
  onAttachLibrary,
  bundleOptions = [],
  onAttachBundle,
  onRemoveLibrary,
  onManageLibrary,
  ensureLibrary,
  children,
}: ComposerSourcesProps & { children: ReactNode }) {
  const [catalog, setCatalog] = useState<IntegrationCatalogResponse>();
  const [eligible, setEligible] = useState<LiveContextCapabilityOption[]>([]);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [dismissedHashPrompt, setDismissedHashPrompt] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!supported) return;
    let active = true;
    setLoading(true);
    setError("");
    void Promise.all([
      integrationApi.catalog(hostId),
      integrationApi.liveCapabilities(runtimeAdapter, hostId),
    ])
      .then(([nextCatalog, nextEligible]) => {
        if (!active) return;
        setCatalog(nextCatalog);
        setEligible(nextEligible);
      })
      .catch((reason) => {
        if (active) setError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [hostId, runtimeAdapter, supported]);

  const options = useMemo(() => buildComposerSourceOptions(catalog, eligible), [catalog, eligible]);
  const selectedIds = selected.map((source) => source.integrationInstanceId);
  const anySupported = supported || librarySupported;
  const rawHashQuery = supported ? sourceHashQuery(prompt) : null;
  const hashQuery = dismissedHashPrompt === prompt ? null : rawHashQuery;
  const pickerOpen = anySupported && (open || hashQuery !== null);
  const pickerQuery = hashQuery === null ? query : hashQuery;
  const rows = useMemo(
    () => filterComposerSourceOptions(options, pickerQuery, selectedIds),
    [options, pickerQuery, selectedIds],
  );
  const suggestions = useMemo(
    () =>
      supported && !open && hashQuery === null
        ? suggestedComposerSources(options, prompt, selectedIds)
        : [],
    [hashQuery, open, options, prompt, selectedIds, supported],
  );
  const optionById = useMemo(
    () => new Map(options.map((option) => [option.id, option])),
    [options],
  );
  // The `#` shortcut is a SOURCE affordance, so a hash query narrows the source
  // list only; the Library section keeps showing everything the host can run
  // rather than going mysteriously empty mid-typing.
  const libraryRows = useMemo(
    () =>
      librarySupported
        ? filterComposerLibraryOptions(libraryOptions, hashQuery ?? query, libraryAttached)
        : [],
    [hashQuery, libraryAttached, libraryOptions, librarySupported, query],
  );

  const bundleRows = useMemo(() => {
    if (!librarySupported) return [];
    const normalized = (hashQuery ?? query).trim().toLowerCase();
    return bundleOptions.filter(
      (option) => !normalized || option.label.toLowerCase().includes(normalized),
    );
  }, [bundleOptions, hashQuery, librarySupported, query]);

  useEffect(() => {
    if (rawHashQuery === null && dismissedHashPrompt !== null) setDismissedHashPrompt(null);
  }, [dismissedHashPrompt, rawHashQuery]);

  // Fetch the Library snapshot the first time the picker is opened, not on
  // every composer render: most sessions are started without attaching
  // anything, and this is a whole-fleet snapshot.
  useEffect(() => {
    if (pickerOpen && librarySupported) ensureLibrary();
  }, [ensureLibrary, librarySupported, pickerOpen]);

  const closePicker = () => {
    if (rawHashQuery !== null) setDismissedHashPrompt(prompt);
    setOpen(false);
    setQuery("");
  };

  const attach = (request: LiveContextCapabilityRequest, label: string) => {
    onAttach(request, label, hashQuery !== null);
    setOpen(false);
    setQuery("");
  };

  const attachBundle = (presetId: string) => {
    onAttachBundle?.(presetId);
    setOpen(false);
    setQuery("");
  };

  const attachLibrary = (assetId: string) => {
    onAttachLibrary(assetId);
    setOpen(false);
    setQuery("");
  };

  const context: ComposerSourcesContextValue = {
    supported,
    selected,
    optionById,
    suggestions,
    pickerOpen,
    openPicker: () => (pickerOpen ? closePicker() : setOpen(true)),
    attach,
    onRemove,
    libraryAttached,
    libraryLabel,
    onRemoveLibrary,
    anySupported,
  };

  return (
    <ComposerSourcesContext value={context}>
      {children}

      <Dialog
        isOpen={pickerOpen}
        onOpenChange={(nextOpen) => !nextOpen && closePicker()}
        width={430}
        maxHeight="75vh"
        purpose="info"
      >
        <Layout
          height="fill"
          header={
            <DialogHeader
              title={`Attach to this ${attachmentTarget}`}
              subtitle={
                attachmentTarget === "automation"
                  ? "Library assets for each fresh job"
                  : "Connected sources and Library MCP servers, for this session only"
              }
              onOpenChange={(nextOpen) => !nextOpen && closePicker()}
            />
          }
          content={
            <LayoutContent padding={3}>
              <VStack gap={3}>
                {hashQuery === null ? (
                  <TextInput
                    label="Search sources and MCP servers"
                    isLabelHidden
                    value={query}
                    onChange={setQuery}
                    placeholder="Search sources and MCP servers"
                    hasAutoFocus
                    width="100%"
                  />
                ) : (
                  <HStack gap={2} vAlign="center">
                    <Icon icon={Hash} size="sm" />
                    <Text type="supporting" color="secondary">
                      Matching “{hashQuery}” from your prompt
                    </Text>
                  </HStack>
                )}
                {loading && <EmptyState isCompact title="Loading connected sources…" />}

                {!loading && rows.length > 0 && (
                  <VStack gap={1}>
                    <Text type="supporting" color="secondary">
                      Connected sources
                    </Text>
                    <List hasDividers density="compact">
                      {rows.map((option) => (
                        <ListItem
                          key={option.id}
                          label={option.label}
                          description={`${option.providerLabel} source capability`}
                          startContent={<StatusDot variant="accent" label="Ready" />}
                          endContent={<Token label="Add" color="blue" size="sm" />}
                          onClick={() => attach(option.request, option.label)}
                        />
                      ))}
                    </List>
                  </VStack>
                )}

                {bundleRows.length > 0 && (
                  <VStack gap={1}>
                    <Text type="supporting" color="secondary">
                      Presets
                    </Text>
                    <List hasDividers density="compact">
                      {bundleRows.map((option) => (
                        <ListItem
                          key={option.presetId}
                          label={option.label}
                          description={option.description}
                          endContent={<Token label="Add all" color="blue" size="sm" />}
                          onClick={() => attachBundle(option.presetId)}
                        />
                      ))}
                    </List>
                  </VStack>
                )}

                {libraryRows.length > 0 && (
                  <VStack gap={1}>
                    <Text type="supporting" color="secondary">
                      Library MCP servers
                    </Text>
                    <List hasDividers density="compact">
                      {libraryRows.map((option) => (
                        <ListItem
                          key={option.assetId}
                          label={option.label}
                          description={
                            option.ready
                              ? option.description
                              : `Needs ${option.missingSecrets} secret${option.missingSecrets === 1 ? "" : "s"} bound on this machine`
                          }
                          startContent={
                            <StatusDot
                              variant={option.ready ? "accent" : "warning"}
                              label={option.ready ? "Ready" : "Missing secrets"}
                            />
                          }
                          endContent={<Token label="Add" color="blue" size="sm" />}
                          onClick={() => attachLibrary(option.assetId)}
                        />
                      ))}
                    </List>
                  </VStack>
                )}

                {!loading &&
                  rows.length === 0 &&
                  libraryRows.length === 0 &&
                  bundleRows.length === 0 && (
                    <EmptyState
                      isCompact
                      title={
                        options.length || libraryOptions.length
                          ? "Nothing matches that search"
                          : "Nothing is available to attach"
                      }
                      description="Connect a source, or import an MCP server into the Library, to attach it here."
                    />
                  )}
                {error && (
                  <Banner status="error" title="Could not load sources" description={error} />
                )}
              </VStack>
            </LayoutContent>
          }
          footer={
            <LayoutFooter hasDivider padding={3}>
              <HStack gap={2} vAlign="center">
                <Text type="supporting" color="secondary">
                  {rows.length + libraryRows.length + bundleRows.length} available
                </Text>
                <StackItem size="fill" />
                <Button
                  label="Library"
                  variant="ghost"
                  onClick={() => {
                    closePicker();
                    onManageLibrary();
                  }}
                />
                {supported && (
                  <Button
                    label="Manage sources"
                    variant="ghost"
                    onClick={() => {
                      closePicker();
                      onManage();
                    }}
                  />
                )}
              </HStack>
            </LayoutFooter>
          }
        />
      </Dialog>
    </ComposerSourcesContext>
  );
}

/**
 * The composer's + menu row for sources. Connected sources and Library MCP
 * servers sit beside files and context because attaching them is the same act;
 * what's attached shows as removable chips in the drawer below the input.
 */
export function useComposerSourcesAttachItem(): ComposerAttachItem {
  const sources = useComposerSources();
  const count = sources.selected.length + sources.libraryAttached.length;
  return {
    label: count ? `Sources and MCP servers (${count})` : "Sources and MCP servers",
    description: sources.anySupported
      ? "Connected sources and Library MCP servers for this session"
      : "This provider transport does not support them",
    icon: Blocks,
    isDisabled: !sources.anySupported,
    onClick: sources.openPicker,
  };
}

/**
 * The attached-source tray. Renders nothing at all until a source is attached
 * or the prompt suggests one, so an empty composer is just the prompt.
 */
export function ComposerSourcesDrawer() {
  const {
    selected,
    optionById,
    suggestions,
    attach,
    onRemove,
    libraryAttached,
    libraryLabel,
    onRemoveLibrary,
  } = useComposerSources();
  const attachedCount = selected.length + libraryAttached.length;
  if (attachedCount === 0 && suggestions.length === 0) return null;

  return (
    <ChatComposerDrawer
      count={attachedCount || undefined}
      label={attachedCount === 1 ? "attachment" : "attachments"}
    >
      <VStack gap={2} paddingInline={3} paddingBlock={1}>
        {attachedCount > 0 && (
          <HStack gap={1} vAlign="center" wrap="wrap">
            {selected.map((source) => {
              const option = optionById.get(source.integrationInstanceId);
              const label = option?.label ?? source.integrationInstanceId;
              return (
                <Token
                  key={source.integrationInstanceId}
                  label={label}
                  size="sm"
                  icon={<Icon icon={Database} size="sm" />}
                  description={`Remove ${label}`}
                  onRemove={() => onRemove(source.integrationInstanceId)}
                />
              );
            })}
            {libraryAttached.map((item) => {
              const label = libraryLabel(item);
              return (
                <Token
                  key={`${item.kind}:${item.assetId}`}
                  label={label}
                  size="sm"
                  color="purple"
                  icon={<Icon icon={item.kind === "skill" ? BookOpen : Blocks} size="sm" />}
                  description={`Remove ${label}`}
                  onRemove={() => onRemoveLibrary(item)}
                />
              );
            })}
          </HStack>
        )}

        {suggestions.length > 0 && (
          <HStack gap={1} vAlign="center" wrap="wrap">
            <Text type="supporting" color="secondary">
              Suggested
            </Text>
            {suggestions.map((option) => (
              <Button
                key={option.id}
                label={option.label}
                tooltip={`Add ${option.label} to this session`}
                variant="ghost"
                size="sm"
                icon={<Icon icon={Plus} size="sm" />}
                onClick={() => attach(option.request, option.label)}
              />
            ))}
          </HStack>
        )}
      </VStack>
    </ChatComposerDrawer>
  );
}
