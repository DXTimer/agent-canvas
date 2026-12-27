import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Which agents this skill works with, and the state of translations for the others. */
export function LibrarySkillCompatibilitySection({ d }: { d: any }) {
  const started = d.translate.filter((translation: any) => translation.hasTranslation);
  return (
    <VStack gap={2}>
      <HStack gap={1} wrap="wrap" vAlign="center">
        <Text type="label" weight="semibold">
          Works with
        </Text>
        {d.compat.map((harness: any, index: number) => (
          <Token
            key={`${harness.name}-${index}`}
            label={harness.stale ? `${harness.name} (out of date)` : harness.name}
            color={harness.stale ? "yellow" : "gray"}
            size="sm"
          />
        ))}
      </HStack>
      {started.length > 0 && (
        <List hasDividers density="compact" header="Translations">
          {started.map((translation: any, index: number) => (
            <ListItem
              key={`${translation.name}-${index}`}
              label={translation.name}
              description={translation.error || undefined}
              endContent={
                <Text type="supporting" color="secondary">
                  {translation.statusLabel}
                </Text>
              }
            />
          ))}
        </List>
      )}
    </VStack>
  );
}
