import { useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ResourceDownloadLink } from "./ResourceDownloadLink";
import { HStack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import type { DirectoryPreviewEntry } from "./types";

export function VirtualizedDirectoryEntries({
  entries,
  fileName,
}: {
  entries: DirectoryPreviewEntry[];
  fileName: string;
}) {
  const parentRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 31,
    getItemKey: (index) => entries[index]?.resource.id ?? index,
    overscan: 6,
    useFlushSync: false,
  });
  return (
    <div
      aria-label={`Files in ${fileName}`}
      className="file-preview-virtual-directory-astryx"
      ref={parentRef}
    >
      <div style={{ position: "relative", height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((item) => {
          const entry = entries[item.index]!;
          return (
            <div
              data-index={item.index}
              key={item.key}
              ref={virtualizer.measureElement}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                transform: `translateY(${item.start}px)`,
              }}
            >
              <HStack className="file-preview-virtual-directory-row-astryx" gap={2} vAlign="center">
                <ResourceDownloadLink
                  label={`Download ${entry.path}`}
                  fileName={entry.fileName}
                  href={entry.resource.contentUrl}
                >
                  {entry.path}
                </ResourceDownloadLink>
                <StackItem size="fill" />
                <Text type="supporting" color="secondary">
                  {entry.mediaType} · {formatBytes(entry.sizeBytes)}
                </Text>
              </HStack>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function formatBytes(value: number) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
}
