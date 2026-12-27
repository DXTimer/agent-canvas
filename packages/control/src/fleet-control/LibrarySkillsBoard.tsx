import { memo, useCallback, useLayoutEffect, useRef, type MouseEvent } from "react";
import { Sparkles } from "lucide-react";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Grid } from "@astryxdesign/core/Grid";
import { Icon } from "@astryxdesign/core/Icon";
import { List, ListItem } from "@astryxdesign/core/List";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";

/* eslint-disable @typescript-eslint/no-explicit-any */

type LibrarySkillsBoardOptions = {
  lib: any;
  renderSourceIcon: (card: any) => any;
};

export function renderLibrarySkillsBoardPanel({
  lib,
  renderSourceIcon,
}: LibrarySkillsBoardOptions) {
  return (
    <HStack height="100%" gap={0}>
      <StackItem size="fill" isScrollable>
        <VStack gap={3} padding={4}>
          <Text type="supporting" color="secondary">
            Identical skill copies share one entry. Open a skill to see every location where it’s
            available.
          </Text>
          <Grid columns={{ minWidth: 150, max: 4, repeat: "fit" }} gap={3}>
            <Selector
              label="Agent"
              value={lib.skillFilters.harness}
              options={[
                { value: "all", label: "All agents" },
                { value: "claude", label: "Claude Code" },
                { value: "codex", label: "Codex" },
              ]}
              onChange={lib.skillFilters.onHarnessValue}
              width="100%"
            />
            <Selector
              label="Host"
              value={lib.skillFilters.host}
              options={[{ value: "all", label: "All hosts" }, ...lib.skillFilters.hosts]}
              onChange={lib.skillFilters.onHostValue}
              width="100%"
            />
            <Selector
              label="Where"
              value={lib.skillFilters.scope}
              options={[
                { value: "all", label: "Anywhere" },
                { value: "global", label: "Everywhere" },
                { value: "project", label: "One project" },
              ]}
              onChange={lib.skillFilters.onScopeValue}
              width="100%"
            />
            <Selector
              label="Status"
              value={lib.skillFilters.status}
              options={[
                { value: "all", label: "Any status" },
                { value: "attention", label: "Needs attention" },
                { value: "unmanaged", label: "Not in the Library" },
              ]}
              onChange={lib.skillFilters.onStatusValue}
              width="100%"
            />
          </Grid>
          {lib.skillCards.length ? (
            <List hasDividers density="spacious">
              {lib.skillCards.map((card: any) => (
                <LibrarySkillRow key={card.id} card={card} renderSourceIcon={renderSourceIcon} />
              ))}
            </List>
          ) : lib.filtering ? (
            <EmptyState
              icon={<Icon icon={Sparkles} size="lg" color="secondary" />}
              title="No skills match"
              description="Nothing matches the search or filters."
              actions={
                <Button label="Clear filters" variant="secondary" onClick={lib.clearFilters} />
              }
            />
          ) : (
            <EmptyState
              icon={<Icon icon={Sparkles} size="lg" color="secondary" />}
              title="No skills yet"
              description="Skills your agents have on your hosts are found automatically. To bring a host's skills into the Library, use Settings → Library."
              actions={
                <Button
                  label="Open Settings → Library"
                  variant="secondary"
                  onClick={lib.onOpenLibrarySettings}
                />
              }
            />
          )}
        </VStack>
      </StackItem>
    </HStack>
  );
}

type SkillRowPresentation = {
  id: string;
  selected?: boolean;
  name: string;
  version?: string;
  desc: string;
  availabilityText: string;
  inLibrary?: boolean;
  isNew?: boolean;
  hasPlugin?: boolean;
  hasUpdate?: boolean;
  note?: string;
  isGithub?: boolean;
  isMarket?: boolean;
  isLocal?: boolean;
  harnessChips: ReadonlyArray<{ name: string; stale?: boolean }>;
};

function LibrarySkillRow({
  card,
  renderSourceIcon,
}: {
  card: any;
  renderSourceIcon: (card: any) => any;
}) {
  const action = useRef(card.onOpen);
  useLayoutEffect(() => {
    action.current = card.onOpen;
  }, [card.onOpen]);
  const onClick = useCallback((event: MouseEvent<Element>) => action.current?.(event), []);
  return (
    <LibrarySkillRowContent
      id={card.id}
      selected={card.selected}
      name={card.name}
      version={card.version}
      desc={card.desc}
      availabilityText={card.availabilityText}
      inLibrary={card.inLibrary}
      isNew={card.isNew}
      hasPlugin={card.hasPlugin}
      hasUpdate={card.hasUpdate}
      note={card.note}
      isGithub={card.isGithub}
      isMarket={card.isMarket}
      isLocal={card.isLocal}
      harnessChips={card.harnessChips}
      onClick={onClick}
      renderSourceIcon={renderSourceIcon}
    />
  );
}

type SkillRowContentProps = SkillRowPresentation & {
  onClick: (event: MouseEvent<Element>) => void;
  renderSourceIcon: (card: any) => any;
};

const LibrarySkillRowContent = memo(function LibrarySkillRowContent({
  onClick,
  renderSourceIcon,
  ...card
}: SkillRowContentProps) {
  return (
    <ListItem
      isSelected={card.selected}
      onClick={onClick}
      startContent={renderSourceIcon(card)}
      label={
        <HStack gap={1} wrap="wrap" vAlign="center">
          <Text type="body" weight="semibold" maxLines={1}>
            {card.name}
          </Text>
          {card.version && <Badge label={card.version} />}
          {card.inLibrary && <Token label="In Library" size="sm" />}
          {card.isNew && <Token label="New" color="green" size="sm" />}
          {card.hasPlugin && <Token label="Plugin" color="purple" size="sm" />}
        </HStack>
      }
      description={
        <VStack gap={1}>
          <Text type="supporting" color="secondary" maxLines={2}>
            {card.desc}
          </Text>
          <Text type="supporting" color="secondary">
            {card.availabilityText}
          </Text>
        </VStack>
      }
      endContent={
        <VStack gap={1} hAlign="end">
          {card.hasUpdate && (
            <HStack gap={1} vAlign="center">
              <StatusDot variant="warning" label="Update available" />
              <Text type="supporting" color="secondary">
                Update
              </Text>
            </HStack>
          )}
          <HStack gap={1} wrap="wrap" hAlign="end">
            {card.harnessChips.map((harness: any, index: number) => (
              <Token
                key={`${card.id}-${harness.name}-${index}`}
                label={harness.name}
                color={harness.stale ? "yellow" : "blue"}
                size="sm"
              />
            ))}
          </HStack>
          {card.note && card.note !== "available" && (
            <Text type="supporting" color="secondary">
              {card.note === "sync needed" ? "Translation out of date" : "Out of date"}
            </Text>
          )}
        </VStack>
      }
    />
  );
}, sameSkillRowContent);

function sameSkillRowContent(previous: SkillRowContentProps, next: SkillRowContentProps) {
  const keys = Object.keys(previous) as Array<keyof SkillRowContentProps>;
  return (
    keys.length === Object.keys(next).length &&
    keys.every((key) => {
      if (key !== "harnessChips") return Object.is(previous[key], next[key]);
      return (
        previous.harnessChips.length === next.harnessChips.length &&
        previous.harnessChips.every(
          (chip, index) =>
            chip.name === next.harnessChips[index]?.name &&
            chip.stale === next.harnessChips[index]?.stale,
        )
      );
    })
  );
}
