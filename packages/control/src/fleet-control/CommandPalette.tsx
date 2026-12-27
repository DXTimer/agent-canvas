import { CommandPalette, CommandPaletteInput } from "@astryxdesign/core/CommandPalette";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import { createStaticSource, type SearchableItem } from "@astryxdesign/core/Typeahead";

/* eslint-disable @typescript-eslint/no-explicit-any */

type PaletteItem = SearchableItem<{
  description: string;
  category: string;
  glyph: string;
  run: () => void;
}>;

export function renderCommandPalette(v: any) {
  const items: PaletteItem[] = v.paletteItems.map((item: any, index: number) => ({
    id: `${item.cat}:${item.label}:${index}`,
    label: item.label,
    auxiliaryData: {
      description: item.desc,
      category: item.cat,
      glyph: item.glyph,
      run: item.run,
    },
  }));
  const source = createStaticSource(items, {
    keywords: (item) => [item.auxiliaryData?.description ?? "", item.auxiliaryData?.category ?? ""],
  });

  return (
    <CommandPalette
      isOpen
      onOpenChange={(isOpen) => {
        if (!isOpen) v.closePalette();
      }}
      searchSource={source}
      label="Agent Canvas command palette"
      width={620}
      maxHeight={440}
      input={
        <CommandPaletteInput
          label="Search Agent Canvas"
          placeholder="Jump to a session, machine, or command…"
        />
      }
      onValueChange={(id) => items.find((item) => item.id === id)?.auxiliaryData?.run()}
      renderItem={(item) => (
        <HStack gap={2} vAlign="center">
          <Text type="body" weight="semibold">
            {item.auxiliaryData?.glyph}
          </Text>
          <VStack gap={0}>
            <Text type="body" weight="medium">
              {item.label}
            </Text>
            <Text type="supporting" color="secondary">
              {item.auxiliaryData?.description}
            </Text>
          </VStack>
          <StackItem size="fill" />
          <Token label={item.auxiliaryData?.category ?? "command"} color="gray" size="sm" />
        </HStack>
      )}
      emptySearchText="No commands match this search"
      emptyBootstrapText="No commands available"
    />
  );
}
