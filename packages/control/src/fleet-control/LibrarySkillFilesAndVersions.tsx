import { FileText, GitCommitHorizontal } from "lucide-react";
import { Badge } from "@astryxdesign/core/Badge";
import { Grid } from "@astryxdesign/core/Grid";
import { Icon } from "@astryxdesign/core/Icon";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";

/* eslint-disable @typescript-eslint/no-explicit-any */

export function LibrarySkillFilesAndVersions({ d }: { d: any }) {
  return (
    <VStack gap={3}>
      <Grid columns={{ minWidth: 280, max: 2, repeat: "fit" }} gap={4}>
        <List hasDividers density="compact" header="Files">
          {d.files.map((file: any) => (
            <ListItem
              key={file.name}
              startContent={<Icon icon={FileText} size="sm" color="secondary" />}
              label={file.name}
              endContent={file.isRoot ? <Token label="Main file" size="sm" /> : undefined}
            />
          ))}
          <ListItem label={d.fileNote} />
        </List>
        <List hasDividers density="compact" header="Versions">
          {d.versions.map((version: any) => (
            <ListItem
              key={version.ver}
              startContent={<Icon icon={GitCommitHorizontal} size="sm" color="secondary" />}
              isSelected={version.isDefault}
              label={version.ver}
              description={version.passText || undefined}
              endContent={version.isDefault ? <Badge label="Current" /> : undefined}
            />
          ))}
        </List>
      </Grid>
      {d.hasPresets && (
        <HStack gap={1} wrap="wrap" vAlign="center">
          <Text type="label" weight="semibold">
            In presets
          </Text>
          {d.presetChips.map((name: string) => (
            <Token key={name} label={name} size="sm" />
          ))}
        </HStack>
      )}
    </VStack>
  );
}
