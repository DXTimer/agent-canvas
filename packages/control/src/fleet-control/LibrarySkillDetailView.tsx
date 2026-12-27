import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { LayoutContent } from "@astryxdesign/core/Layout";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import { LibrarySkillCompatibilitySection } from "./LibrarySkillCompatibilitySection";
import { LibrarySkillFilesAndVersions } from "./LibrarySkillFilesAndVersions";
import { LibrarySkillFleetSection } from "./LibrarySkillFleetSection";
import { LibrarySkillLineageSection } from "./LibrarySkillLineageSection";
import { LibrarySkillInstallPanel } from "./LibrarySkillInstallPanel";
import { LibrarySkillImportPanel } from "./LibrarySkillImportPanel";

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * One skill, as a page beside the list. It leads with using it (or adding it
 * to the Library first); where it lives, its files, history and translations
 * are folded away below.
 */
export function renderLibrarySkillDetailView(lib: any) {
  const d = lib.detail;
  const translations = d.translate.filter((translation: any) => !translation.canPromote);
  const reviews = d.translate.filter((translation: any) => translation.canPromote);
  return (
    <LayoutContent padding={4} isScrollable>
      <VStack gap={5} data-library-skill-page={d.id}>
        <VStack gap={2}>
          <HStack gap={1.5} wrap="wrap" vAlign="center">
            {d.curVer && <Badge label={d.curVer} />}
            <Token label={d.inLibrary ? "In Library" : "Not in the Library yet"} size="sm" />
            <Token label={d.scopeText} size="sm" />
          </HStack>
          {d.desc && (
            <Text type="body" color="secondary" maxLines={4}>
              {d.desc}
            </Text>
          )}
        </VStack>
        <HStack gap={2} wrap="wrap">
          {d.inLibrary ? (
            <Button label="Use in session" variant="primary" onClick={d.onUse} />
          ) : (
            <Button label="Add to Library" variant="primary" onClick={d.importToLibrary.onOpen} />
          )}
          <Button label="Add to preset…" variant="secondary" onClick={d.onAddToBundle} />
          <DropdownMenu
            button={{ label: "More", variant: "ghost" }}
            items={[
              { label: "Make available on a host…", onClick: d.install.onOpen },
              ...(d.inLibrary && !d.importToLibrary.current
                ? [{ label: "Update the Library copy…", onClick: d.importToLibrary.onOpen }]
                : []),
              ...translations.map((translation: any) => ({
                label: `Translate for ${translation.name}`,
                isDisabled: translation.statusLabel === "Translating",
                onClick: translation.onTranslate,
              })),
              ...reviews.map((translation: any) => ({
                label: `Use the ${translation.name} translation`,
                onClick: translation.onPromote,
              })),
            ]}
          />
        </HStack>

        <LibrarySkillImportPanel model={d.importToLibrary} />
        <LibrarySkillInstallPanel install={d.install} />

        <Collapsible trigger={`Where it's available (${d.coverNote})`} defaultIsOpen>
          <LibrarySkillFleetSection d={d} />
        </Collapsible>
        <Collapsible trigger="Files and versions" defaultIsOpen={false}>
          <LibrarySkillFilesAndVersions d={d} />
        </Collapsible>
        {(d.hasTranslate || d.hasLineage) && (
          <Collapsible trigger="Other agents" defaultIsOpen={false}>
            <VStack gap={3}>
              <LibrarySkillCompatibilitySection d={d} />
              <LibrarySkillLineageSection d={d} />
            </VStack>
          </Collapsible>
        )}
      </VStack>
    </LayoutContent>
  );
}
