import React from "react";
import type { ProviderCatalog, StructuredTurnInput } from "@agent-canvas/shared";
import { Button } from "@astryxdesign/core/Button";
import { IconButton } from "@astryxdesign/core/IconButton";
import { ToggleButton } from "@astryxdesign/core/ToggleButton";
import { Icon } from "@astryxdesign/core/Icon";
import { Popover } from "@astryxdesign/core/Popover";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Bot, Check, ChevronDown, Search, Settings, Star } from "lucide-react";
import { providerMarkForKind } from "../ui/ProviderIcon";
import { ProviderModelFields } from "./ProviderModelFields";

export type ComposerProvider = {
  id: string;
  label: string;
  kind?: string;
  disabled?: boolean;
  reason?: string;
};
export type ComposerProviderPicker = {
  activeId: string;
  providers: ComposerProvider[];
  loadProviders?: () => Promise<ComposerProvider[]>;
  loadCatalog: (id: string) => Promise<ProviderCatalog>;
  selectProvider: (id: string) => void | Promise<void>;
  manageProviders?: () => void;
};
type ModelOptions = Pick<
  StructuredTurnInput,
  "model" | "reasoningEffort" | "serviceTier" | "config"
>;
const optionsKey = (provider: string, model: string) =>
  `agent-canvas:model-options:${JSON.stringify([provider, model])}`;

function rememberedOptions(provider: string, model: string): ModelOptions {
  try {
    const value = JSON.parse(localStorage.getItem(optionsKey(provider, model)) ?? "null");
    if (value && value.model === model)
      return {
        model,
        reasoningEffort: value.reasoningEffort,
        serviceTier: value.serviceTier,
        config: value.config,
      };
  } catch {
    /* Storage is optional. */
  }
  return {
    model: model || undefined,
    reasoningEffort: undefined,
    serviceTier: undefined,
    config: undefined,
  };
}

function rememberOptions(provider: string, value: ModelOptions, model?: string) {
  if (!model) return;
  try {
    localStorage.setItem(
      optionsKey(provider, model),
      JSON.stringify({
        model,
        reasoningEffort: value.reasoningEffort,
        serviceTier: value.serviceTier,
        config: value.config,
      }),
    );
  } catch {
    /* Storage is optional. */
  }
}

/** One composer-owned picker; provider mutations still use the host's continuation policy. */
export function ComposerModelPicker({
  catalog,
  value,
  onChange,
  providerPicker,
  provider,
  isDisabled,
  scope,
  open,
  onOpenChange,
  onBusyChange,
}: {
  catalog?: ProviderCatalog;
  value: ModelOptions;
  onChange: (value: ModelOptions) => void;
  providerPicker?: ComposerProviderPicker;
  provider?: ComposerProvider;
  isDisabled?: boolean;
  scope: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const activeId = providerPicker?.activeId ?? provider?.id ?? scope;
  const [providers, setProviders] = React.useState<ComposerProvider[]>([]);
  const [catalogs, setCatalogs] = React.useState<Record<string, ProviderCatalog>>({});
  const [selectedProvider, setSelectedProvider] = React.useState(activeId);
  const [query, setQuery] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [loading, setLoading] = React.useState(false);
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [error, setError] = React.useState("");
  const [favorites, setFavorites] = React.useState<string[]>(() => {
    try {
      const value = JSON.parse(localStorage.getItem("agent-canvas:model-favorites") ?? "[]");
      return Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === "string")
        : [];
    } catch {
      return [];
    }
  });
  const root = React.useRef<HTMLElement>(null);
  const loader = React.useRef(providerPicker);
  loader.current = providerPicker;
  const latestCatalog = React.useRef(catalog);
  latestCatalog.current = catalog;
  const latestProvider = React.useRef(provider);
  latestProvider.current = provider;
  const selectedModel = catalog?.models.find(
    (model) => model.id === (value.model ?? catalog.currentModel),
  );
  const modelId = value.model ?? catalog?.currentModel;
  const hasOptions = Boolean(
    selectedModel?.reasoningEfforts?.length ||
    selectedModel?.serviceTiers?.length ||
    catalog?.configOptions.some((option) => option.options?.length),
  );
  const label = [
    selectedModel?.name ?? modelId ?? "Default model",
    value.reasoningEffort,
    value.serviceTier,
  ]
    .filter(Boolean)
    .join(" · ");
  const currentProvider =
    providerPicker?.providers.find((provider) => provider.id === activeId) ?? provider;

  React.useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const focusFrame = requestAnimationFrame(() =>
      root.current?.querySelector<HTMLInputElement>(".composer-model-picker input")?.focus(),
    );
    const currentCatalog = latestCatalog.current;
    setQuery("");
    setSelectedProvider(activeId);
    setError("");
    setErrors({});
    setCatalogs(currentCatalog ? { [activeId]: currentCatalog } : {});
    setLoading(true);
    const picker = loader.current;
    const initial = picker?.providers ?? [
      latestProvider.current ?? { id: activeId, label: "Current provider" },
    ];
    setProviders(initial);
    void (async () => {
      const entries = picker?.loadProviders ? await picker.loadProviders() : initial;
      if (cancelled) return;
      setProviders(entries);
      await Promise.all(
        entries.map(async (provider) => {
          if ((provider.id === activeId && currentCatalog) || provider.disabled || !picker) return;
          try {
            const result = await picker.loadCatalog(provider.id);
            if (!cancelled) setCatalogs((values) => ({ ...values, [provider.id]: result }));
          } catch (reason) {
            if (!cancelled)
              setErrors((values) => ({
                ...values,
                [provider.id]: reason instanceof Error ? reason.message : String(reason),
              }));
          }
        }),
      );
    })()
      .catch((reason) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      cancelAnimationFrame(focusFrame);
    };
  }, [open, activeId]);

  const favoriteKey = (provider: string, model: string) => JSON.stringify([provider, model]);
  const rows = providers
    .flatMap((provider) => {
      const providerCatalog =
        provider.id === activeId ? (catalog ?? catalogs[provider.id]) : catalogs[provider.id];
      if (!providerCatalog || provider.disabled) return [];
      const models =
        providerCatalog.models.length && providerCatalog.capabilities?.modelSelection !== false
          ? providerCatalog.models
          : [{ id: "", name: "Provider default" }];
      return models.map((model) => ({ provider, model }));
    })
    .filter(({ provider, model }) => {
      if (query.trim())
        return `${provider.label} ${model.name} ${model.id} ${model.description ?? ""}`
          .toLowerCase()
          .includes(query.trim().toLowerCase());
      if (selectedProvider === "favorites")
        return favorites.includes(favoriteKey(provider.id, model.id));
      return provider.id === selectedProvider;
    });
  const select = async (provider: ComposerProvider, model: string) => {
    if (busy || isDisabled || provider.disabled) return;
    setBusy(true);
    onBusyChange?.(true);
    setError("");
    try {
      rememberOptions(activeId, value, modelId);
      if (provider.id !== activeId) await providerPicker?.selectProvider(provider.id);
      onChange(rememberedOptions(provider.id, model));
      onOpenChange(false);
      // Popover restores its trigger first; the composer then resumes the writing flow.
      requestAnimationFrame(() =>
        root.current
          ?.closest(".coding-conversation-column")
          ?.querySelector<HTMLElement>('[contenteditable="true"]')
          ?.focus(),
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
      onBusyChange?.(false);
    }
  };
  const toggleFavorite = (key: string) => {
    const next = favorites.includes(key)
      ? favorites.filter((value) => value !== key)
      : [...favorites, key];
    setFavorites(next);
    try {
      localStorage.setItem("agent-canvas:model-favorites", JSON.stringify(next));
    } catch {
      /* Storage is optional. */
    }
  };
  const focusChoices = (event: React.KeyboardEvent<HTMLElement>) => {
    if (
      event.defaultPrevented ||
      (event.target as HTMLElement).closest('[role="combobox"], [role="listbox"]')
    )
      return;
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    if (["Home", "End"].includes(event.key) && (event.target as HTMLElement).tagName === "INPUT")
      return;
    const choices = [
      ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[data-model-choice]:not([aria-disabled="true"]):not(:disabled)',
      ),
    ];
    if (!choices.length) return;
    const index = choices.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? choices.length - 1
          : index === -1
            ? event.key === "ArrowUp"
              ? choices.length - 1
              : 0
            : (index + (event.key === "ArrowUp" ? -1 : 1) + choices.length) % choices.length;
    event.preventDefault();
    choices[next]?.focus();
  };
  const selectedEntry = providers.find((provider) => provider.id === selectedProvider);
  return (
    <HStack ref={root} className="composer-model-control" gap={0}>
      <Popover
        className="composer-model-popover"
        label="Model options"
        hasAutoFocus={false}
        placement="above"
        alignment="start"
        width="min(calc(var(--spacing-12) * 9), calc(100vw - var(--spacing-6)))"
        isOpen={open}
        onOpenChange={onOpenChange}
        content={
          <HStack
            gap={0}
            width="100%"
            className="composer-model-picker"
            onKeyDown={focusChoices}
            // The inline popover lives inside ChatComposer's click-to-focus
            // surface. Its inputs must keep their own focus after every click.
            onClick={(event) => event.stopPropagation()}
          >
            {providerPicker && providers.length > 0 && (
              <VStack
                gap={1}
                padding={2}
                className="composer-provider-rail"
                role="group"
                aria-label="Providers"
              >
                <ToggleButton
                  label="Favorite models"
                  tooltip="Favorites"
                  isIconOnly
                  size="sm"
                  icon={<Icon icon={Star} size="sm" />}
                  isPressed={selectedProvider === "favorites"}
                  onPressedChange={() => {
                    setSelectedProvider("favorites");
                    setQuery("");
                  }}
                />
                {providers.map((provider) => (
                  <ToggleButton
                    key={provider.id}
                    label={provider.label}
                    tooltip={provider.reason ?? provider.label}
                    isIconOnly
                    size="sm"
                    icon={<Icon icon={providerMarkForKind(provider.kind) ?? Bot} size="sm" />}
                    isPressed={selectedProvider === provider.id}
                    onPressedChange={() => {
                      setSelectedProvider(provider.id);
                      setQuery("");
                    }}
                  />
                ))}
                {providerPicker?.manageProviders && (
                  <IconButton
                    label="Manage provider profiles"
                    tooltip="Manage provider profiles"
                    icon={<Icon icon={Settings} size="sm" />}
                    size="sm"
                    variant="ghost"
                    isDisabled={busy}
                    onClick={() => {
                      onOpenChange(false);
                      providerPicker.manageProviders?.();
                    }}
                  />
                )}
              </VStack>
            )}
            <StackItem size="fill">
              <VStack gap={0} className="composer-model-content" width="100%">
                <VStack padding={2} className="composer-model-search-row">
                  <TextInput
                    label="Search models"
                    isLabelHidden
                    hasAutoFocus
                    startIcon={Search}
                    placeholder="Search models…"
                    value={query}
                    onChange={setQuery}
                    size="sm"
                    width="100%"
                    hasClear
                    className="composer-model-search"
                  />
                </VStack>
                <VStack
                  gap={0}
                  padding={2}
                  className="composer-model-list"
                  role="group"
                  aria-label="Models"
                  isScrollable
                >
                  {rows.map(({ provider, model }) => (
                    <HStack
                      key={favoriteKey(provider.id, model.id)}
                      gap={0}
                      vAlign="center"
                      width="100%"
                    >
                      <StackItem size="fill">
                        <Button
                          label={model.name}
                          variant="ghost"
                          size="sm"
                          width="100%"
                          data-model-choice="true"
                          isDisabled={busy || isDisabled}
                          onClick={() => void select(provider, model.id)}
                          className="composer-model-row"
                        >
                          <HStack gap={2} vAlign="center" width="100%">
                            <Icon icon={providerMarkForKind(provider.kind) ?? Bot} size="sm" />
                            <StackItem size="fill">
                              <VStack gap={0}>
                                <Text type="supporting" color="primary" weight="medium">
                                  {model.name}
                                </Text>
                                {providerPicker && (
                                  <Text
                                    type="supporting"
                                    color="secondary"
                                    className="composer-model-secondary"
                                    maxLines={1}
                                  >
                                    {provider.label}
                                  </Text>
                                )}
                              </VStack>
                            </StackItem>
                            {provider.id === activeId && model.id === modelId && (
                              <Icon icon={Check} size="sm" />
                            )}
                          </HStack>
                        </Button>
                      </StackItem>
                      <IconButton
                        label={`${favorites.includes(favoriteKey(provider.id, model.id)) ? "Unfavorite" : "Favorite"} ${model.name}`}
                        tooltip="Favorite model"
                        variant="ghost"
                        size="sm"
                        icon={
                          <Icon
                            icon={Star}
                            size="sm"
                            color={
                              favorites.includes(favoriteKey(provider.id, model.id))
                                ? "accent"
                                : "secondary"
                            }
                          />
                        }
                        onClick={() => toggleFavorite(favoriteKey(provider.id, model.id))}
                      />
                    </HStack>
                  ))}
                  {!rows.length && (
                    <Text type="supporting" color="secondary" role="status">
                      {selectedEntry?.reason ??
                        errors[selectedProvider] ??
                        (loading
                          ? "Loading models…"
                          : selectedProvider === "favorites"
                            ? "Star a model to keep it here."
                            : "No models found.")}
                    </Text>
                  )}
                  {!rows.length &&
                    selectedEntry &&
                    !selectedEntry.disabled &&
                    errors[selectedProvider] && (
                      <Button
                        label={`Use ${selectedEntry.label}`}
                        size="sm"
                        variant="ghost"
                        isDisabled={busy || isDisabled}
                        onClick={() => void select(selectedEntry, "")}
                      />
                    )}
                </VStack>
                {catalog && hasOptions && selectedProvider === activeId && !query && (
                  <VStack gap={0} padding={2} className="composer-model-settings">
                    <ProviderModelFields
                      catalog={catalog}
                      value={value}
                      onChange={(next) => {
                        rememberOptions(activeId, { ...value, ...next }, modelId);
                        onChange(next);
                      }}
                      size="sm"
                      showModel={false}
                      layout="rows"
                      disabled={busy || isDisabled}
                    />
                  </VStack>
                )}
                {error && (
                  <Text
                    type="supporting"
                    color="secondary"
                    role="alert"
                    className="composer-model-notice"
                  >
                    {error}
                  </Text>
                )}
                {busy && (
                  <Text
                    type="supporting"
                    color="secondary"
                    role="status"
                    className="composer-model-notice"
                  >
                    Continuing with provider…
                  </Text>
                )}
              </VStack>
            </StackItem>
          </HStack>
        }
      >
        <Button
          label={label}
          aria-description={
            currentProvider
              ? `${currentProvider.label} · ${label}`
              : "Model and reasoning for this message"
          }
          variant="ghost"
          size="sm"
          isDisabled={isDisabled || busy}
          icon={
            currentProvider ? (
              <Icon icon={providerMarkForKind(currentProvider.kind) ?? Bot} size="sm" />
            ) : undefined
          }
          endContent={<Icon icon={ChevronDown} size="sm" />}
        />
      </Popover>
    </HStack>
  );
}
