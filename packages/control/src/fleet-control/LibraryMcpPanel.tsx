import { Plus, PlugZap } from "lucide-react";
import { Badge } from "@astryxdesign/core/Badge";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { List, ListItem } from "@astryxdesign/core/List";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";

/* eslint-disable @typescript-eslint/no-explicit-any */

type LibraryMcpPanelOptions = {
  lib: any;
  renderSourceIcon: (card: any) => any;
};

export function renderLibraryMcpPanel({ lib, renderSourceIcon }: LibraryMcpPanelOptions) {
  return (
    <VStack height="100%" gap={0}>
      {lib.restart.show && (
        <StatusNotice
          source="Library"
          status="warning"
          title={`${lib.restart.names} ${lib.restart.plural ? "were" : "was"} changed`}
          description="New sessions get the new settings. Sessions already running keep the old ones until you restart them from the session's ⋯ menu → MCP servers…."
          endContent={
            <Button label="Got it" variant="secondary" onClick={lib.restart.onAcknowledge} />
          }
        />
      )}
      <StackItem size="fill" isScrollable>
        <VStack gap={3} padding={4}>
          <HStack gap={3} vAlign="center">
            <Text type="supporting" color="secondary">
              Tools your agents can call. Open one to use it in a session or install it on a host.
            </Text>
            <StackItem size="fill" />
            <SegmentedControl
              label="Comes from"
              value={lib.source}
              onChange={(value) => {
                const source = lib.sourceChips.find((item: any) => item.key === value);
                source?.onPick();
              }}
            >
              {lib.sourceChips.map((source: any) => (
                <SegmentedControlItem key={source.key} value={source.key} label={source.label} />
              ))}
            </SegmentedControl>
          </HStack>
          {lib.mcpCards.length ? (
            <List hasDividers density="spacious">
              {lib.mcpCards.map((card: any) => (
                <ListItem
                  key={card.id}
                  isSelected={card.selected}
                  onClick={card.onOpen}
                  startContent={renderSourceIcon(card)}
                  label={
                    <HStack gap={1} wrap="wrap" vAlign="center">
                      <Text type="body" weight="semibold" maxLines={1}>
                        {card.name}
                      </Text>
                      {card.version && <Badge label={card.version} />}
                      {card.needsRestart && (
                        <Token label="Restart needed" color="yellow" size="sm" />
                      )}
                    </HStack>
                  }
                  description={
                    <VStack gap={1}>
                      <Text type="supporting" color="secondary" maxLines={2}>
                        {card.desc}
                      </Text>
                      <Text type="supporting" color="secondary">
                        {[card.transport, card.toolsText, card.coverText]
                          .filter(Boolean)
                          .join(" · ")}
                      </Text>
                    </VStack>
                  }
                  endContent={
                    <HStack gap={1} vAlign="center">
                      <StatusDot
                        variant={card.running ? "success" : "neutral"}
                        label={card.runningText}
                        isPulsing={card.running}
                      />
                      <Text type="supporting" color="secondary">
                        {card.runningText}
                      </Text>
                    </HStack>
                  }
                />
              ))}
            </List>
          ) : lib.filtering ? (
            <EmptyState
              icon={<Icon icon={PlugZap} size="lg" color="secondary" />}
              title="No MCP servers match"
              description="Nothing matches the search or filter."
              actions={
                <Button label="Clear filters" variant="secondary" onClick={lib.clearFilters} />
              }
            />
          ) : (
            <EmptyState
              icon={<Icon icon={PlugZap} size="lg" color="secondary" />}
              title="No MCP servers yet"
              description="Add one by its command or URL, or bring the ones your hosts already use in from Settings → Library."
              actions={
                <HStack gap={2}>
                  <Button
                    label="Add MCP server"
                    variant="primary"
                    icon={<Icon icon={Plus} size="sm" />}
                    onClick={lib.onAddMcp}
                  />
                  <Button
                    label="Open Settings → Library"
                    variant="secondary"
                    onClick={lib.onOpenLibrarySettings}
                  />
                </HStack>
              }
            />
          )}
        </VStack>
      </StackItem>
    </VStack>
  );
}
