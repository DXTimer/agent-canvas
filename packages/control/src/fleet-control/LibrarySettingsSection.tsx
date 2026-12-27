import { useState } from "react";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { Heading, Text } from "@astryxdesign/core/Text";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { LibraryImportConfigPanel } from "./LibraryImportConfigPanel";

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Settings → Library: the host-wide, now-and-then jobs that used to sit in the
 * Library header. Bringing a host's existing skills and MCP servers in, and
 * looking again for MCP servers your agents already use.
 */
export function LibrarySettingsSection({ library }: { library?: any }) {
  const [scanning, setScanning] = useState(false);
  const [scanned, setScanned] = useState(false);
  if (!library)
    return (
      <Text type="supporting" color="secondary">
        Loading the Library…
      </Text>
    );
  const scan = async () => {
    setScanning(true);
    setScanned(false);
    try {
      await library.settings.onScan();
      setScanned(true);
    } finally {
      setScanning(false);
    }
  };
  return (
    <VStack gap={6}>
      <LibraryImportConfigPanel model={library.importConfig} />
      <Divider />
      <VStack gap={2}>
        <Heading level={3}>Look for MCP servers</Heading>
        <Text type="supporting" color="secondary">
          Check Claude Code and Codex on your hosts for MCP servers they already use, and list them
          in the Library. Nothing on the hosts changes.
        </Text>
        <HStack>
          <Button
            label="Look now"
            variant="secondary"
            isLoading={scanning}
            onClick={() => void scan()}
          />
        </HStack>
        {scanned && !library.settings.error && (
          <StatusNotice
            source="Library settings"
            status="success"
            title="Done. The MCP servers tab is up to date."
          />
        )}
        {library.settings.error && (
          <StatusNotice
            source="Library settings"
            status="error"
            title="That didn't work"
            description={library.settings.error}
          />
        )}
      </VStack>
    </VStack>
  );
}
