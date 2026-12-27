import { useEffect, useMemo, useRef, useState } from "react";
import { Database } from "lucide-react";
import type { DataConnectionRecord, SourceItemRecord } from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Token } from "@astryxdesign/core/Token";
import { externalDataApi } from "../data/client-external-data";
import { canvasSourcePickerRows } from "./canvas-source-model";

export function CanvasSourcePicker({
  placedSourceItemIds,
  onPlace,
  onManage,
}: {
  placedSourceItemIds: string[];
  onPlace: (sourceItemId: string) => Promise<void>;
  onManage: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [sources, setSources] = useState<SourceItemRecord[]>([]);
  const [connections, setConnections] = useState<DataConnectionRecord[]>([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [placingId, setPlacingId] = useState("");
  const [error, setError] = useState("");
  const triggerRef = useRef<HTMLButtonElement>(null);

  const closePicker = () => {
    setOpen(false);
    globalThis.requestAnimationFrame(() => triggerRef.current?.focus());
  };

  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    setError("");
    void Promise.all([externalDataApi.sources(), externalDataApi.connections()])
      .then(([nextSources, nextConnections]) => {
        if (!active) return;
        setSources(nextSources);
        setConnections(nextConnections);
      })
      .catch((reason) => {
        if (active) setError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open]);

  const rows = useMemo(
    () => canvasSourcePickerRows(sources, connections, query, placedSourceItemIds),
    [connections, placedSourceItemIds, query, sources],
  );

  const place = async (sourceItemId: string) => {
    setPlacingId(sourceItemId);
    setError("");
    try {
      await onPlace(sourceItemId);
      closePicker();
      setQuery("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setPlacingId("");
    }
  };

  return (
    <>
      <Button
        ref={triggerRef}
        label="Sources"
        variant="secondary"
        size="sm"
        icon={<Icon icon={Database} size="sm" />}
        onClick={() => setOpen(true)}
        aria-expanded={open}
        aria-haspopup="dialog"
      />
      <Dialog
        isOpen={open}
        onOpenChange={(nextOpen) => !nextOpen && closePicker()}
        width={430}
        maxHeight="80vh"
        purpose="info"
      >
        <Layout
          height="fill"
          header={
            <DialogHeader
              title="Add source"
              subtitle="Place durable context on this canvas"
              onOpenChange={(nextOpen) => !nextOpen && closePicker()}
            />
          }
          content={
            <LayoutContent padding={3}>
              <VStack gap={3}>
                <TextInput
                  label="Search sources"
                  isLabelHidden
                  value={query}
                  onChange={setQuery}
                  placeholder="Search sources"
                  hasAutoFocus
                  width="100%"
                />
                {loading ? (
                  <EmptyState isCompact title="Loading sources…" />
                ) : rows.length ? (
                  <List density="compact" hasDividers>
                    {rows.map((row) => (
                      <ListItem
                        key={row.id}
                        label={row.title}
                        description={`${row.connectionLabel} · ${row.kind} · ${row.statusLabel}`}
                        isDisabled={!row.ready || Boolean(placingId)}
                        onClick={row.ready && !placingId ? () => void place(row.id) : undefined}
                        startContent={
                          <StatusDot variant={row.ready ? "accent" : "neutral"} label={row.kind} />
                        }
                        endContent={
                          <Token
                            label={
                              placingId === row.id
                                ? "Adding…"
                                : row.placed
                                  ? "On canvas"
                                  : row.revisionLabel
                            }
                            color={row.placed ? "green" : "gray"}
                            size="sm"
                          />
                        }
                      />
                    ))}
                  </List>
                ) : (
                  <EmptyState
                    isCompact
                    title={sources.length ? "No matching sources" : "No captured sources yet"}
                    description={
                      sources.length
                        ? "Try a different search."
                        : "Capture a source in the source library before placing it on a canvas."
                    }
                  />
                )}
                {error && (
                  <Banner status="error" title="Source action failed" description={error} />
                )}
              </VStack>
            </LayoutContent>
          }
          footer={
            <LayoutFooter hasDivider padding={3}>
              <HStack gap={2} vAlign="center">
                <Text type="supporting" color="secondary">
                  {rows.length} available
                </Text>
                <StackItem size="fill" />
                <Button
                  label="Manage source library"
                  variant="ghost"
                  onClick={() => {
                    closePicker();
                    onManage();
                  }}
                />
              </HStack>
            </LayoutFooter>
          }
        />
      </Dialog>
    </>
  );
}
