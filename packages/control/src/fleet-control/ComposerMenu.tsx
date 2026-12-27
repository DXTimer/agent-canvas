import { Dialog } from "@astryxdesign/core/Dialog";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Token } from "@astryxdesign/core/Token";
import { providerMarkForKind } from "../ui/ProviderIcon";

/* eslint-disable @typescript-eslint/no-explicit-any */

export function renderComposerMenu(v: any) {
  const menu = v.cmenu;
  if (!menu.position) return null;
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => !open && v.closeComposerMenu()}
      width={menu.position.width}
      // Leave room above the menu for the viewport gutter. A fixed height can
      // push the search field offscreen when the composer sits near the top.
      maxHeight={`min(calc(var(--size-element-lg) * 10), calc(100dvh - ${
        menu.position.top ?? menu.position.bottom
      }px - var(--spacing-2)))`}
      position={
        menu.position.top !== undefined
          ? { start: menu.position.start, top: menu.position.top }
          : { start: menu.position.start, bottom: menu.position.bottom }
      }
      purpose="info"
      padding={2}
      aria-label="Session composer options"
    >
      {/*
        `minHeight={0}` lets this stack shrink inside the dialog's max-height
        instead of overflowing it — without it the list was simply clipped and
        nothing below the cut (Manage profiles, the last profiles) was reachable.

        The `data-autofocus` sink: `<dialog>.showModal()` focuses the first
        focusable descendant, so the machine menu — the one with no search box —
        opened with an accent focus ring already drawn around its first row, as
        if that host were half-picked. Astryx focuses `[data-autofocus]` in
        preference, so pointing it at this inert container absorbs the opening
        focus with nothing to draw. Tab still walks into the list and rings the
        row it actually lands on. Only claimed when there is no search input,
        which legitimately wants that focus (and is a normal place for a ring).
      */}
      <VStack
        gap={2}
        minHeight={0}
        {...(menu.showSearch ? {} : { tabIndex: -1, "data-autofocus": true })}
      >
        {menu.showSearch && (
          <TextInput
            label="Search options"
            isLabelHidden
            value={menu.q}
            onChange={menu.onQValue}
            placeholder={menu.placeholder}
            hasAutoFocus
            width="100%"
          />
        )}
        {menu.items.length ? (
          // The scroll region: fills what the search box leaves and scrolls its
          // own overflow. The scrollbar is hidden — the menu is ~280px wide and
          // a gutter there costs more than it tells you.
          <StackItem size="fill" isScrollable className="scroll-no-scrollbar">
            <List density="compact">
              {menu.items.map((item: any, index: number) => {
                // Profile rows carry the harness's brand mark, so a profile whose
                // custom label says nothing about its harness ("Turbo") is still
                // identifiable at a glance. Project/host rows keep their glyph.
                const mark = providerMarkForKind(item.iconKind);
                return (
                  <ListItem
                    key={`${item.label}-${index}`}
                    label={item.label}
                    description={item.meta || undefined}
                    isDisabled={Boolean(item.disabled)}
                    onClick={item.disabled ? undefined : item.pick}
                    startContent={
                      mark ? (
                        <Icon icon={mark} size="md" />
                      ) : (
                        <Text type="body" weight="semibold">
                          {item.icon}
                        </Text>
                      )
                    }
                    endContent={
                      <HStack gap={1} vAlign="center">
                        {item.check && <Token label="Selected" color="green" size="sm" />}
                      </HStack>
                    }
                  />
                );
              })}
            </List>
          </StackItem>
        ) : (
          <EmptyState title={menu.emptyText} isCompact />
        )}
      </VStack>
    </Dialog>
  );
}
