import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { FinalizeSavedImageEditResponse } from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Center } from "@astryxdesign/core/Center";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { FileImportHttpError } from "../file-import/client";
import { ImageEditorModal } from "../image-editor/ImageEditorModal";
import type { ImageEditorSaveResult } from "../image-editor/image-editor-model";
import type { ManagedImageEditorTarget } from "../image-editor/managed-image-editor-target";
import { createHttpImageEditClient, type ImageEditClient } from "./client";
import { loadManagedImageEdit, type LoadedManagedImageEdit } from "./load";
import { saveManagedImageEdit } from "./save";

const browserImageEditClient = createHttpImageEditClient();

export function ManagedImageEditorSession({
  client = browserImageEditClient,
  onClose,
  onCommitted,
  target,
}: {
  client?: ImageEditClient;
  onClose: () => void;
  onCommitted: (
    response: FinalizeSavedImageEditResponse,
    mode: "update_source" | "create_copy",
  ) => void | Promise<void>;
  target: ManagedImageEditorTarget;
}) {
  const [loaded, setLoaded] = useState<LoadedManagedImageEdit | null>(null);
  const [loadError, setLoadError] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const operationIds = useRef(new Map<string, string>());

  useEffect(() => {
    const controller = new AbortController();
    setLoaded(null);
    setLoadError("");
    void loadManagedImageEdit({ client, signal: controller.signal, target }).then(
      setLoaded,
      (error) => {
        if (controller.signal.aborted) return;
        setLoadError(error instanceof Error ? error.message : String(error));
      },
    );
    return () => controller.abort();
  }, [client, loadAttempt, target]);

  const persist = async (result: ImageEditorSaveResult, mode: "update_source" | "create_copy") => {
    const operationKey = `${mode}:${result.blob.size}:${JSON.stringify(result.document)}`;
    let idempotencyKey = operationIds.current.get(operationKey);
    if (!idempotencyKey) {
      idempotencyKey = globalThis.crypto.randomUUID();
      operationIds.current.set(operationKey, idempotencyKey);
    }
    const response = await saveManagedImageEdit({
      client,
      idempotencyKey,
      mode,
      result,
      target,
    });
    await onCommitted(response, mode);
    onClose();
  };

  const contents = loaded ? (
    <ImageEditorModal
      initialDocument={loaded.initialDocument}
      isSaveConflict={(error) => error instanceof FileImportHttpError && error.status === 409}
      onDiscard={onClose}
      onSave={(result) => persist(result, target.saveMode)}
      onSaveAsCopy={
        target.saveMode === "update_source" ? (result) => persist(result, "create_copy") : undefined
      }
      saveLabel={target.saveMode === "create_copy" ? "Save edited copy" : "Save new version"}
      source={loaded.source}
      title={`Edit ${target.title}`}
    />
  ) : (
    <Center
      aria-label={`Loading editor for ${target.title}`}
      aria-modal="true"
      className="managed-image-editor-loading-astryx"
      role="dialog"
    >
      <Card elevation="high" maxWidth={420} padding={5} width="calc(100% - 32px)">
        <VStack gap={3} hAlign="center">
          {loadError ? (
            <Banner status="error" title="Could not load managed image" description={loadError} />
          ) : (
            <HStack gap={2} role="status" vAlign="center">
              <StatusDot label="Loading managed image" variant="accent" isPulsing />
              <Text type="body">Loading the exact managed image…</Text>
            </HStack>
          )}
          <HStack gap={2} hAlign="center">
            {loadError ? (
              <Button
                label="Retry"
                onClick={() => setLoadAttempt((value) => value + 1)}
                variant="primary"
              />
            ) : null}
            <Button label="Cancel" onClick={onClose} variant="secondary" />
          </HStack>
        </VStack>
      </Card>
    </Center>
  );

  return createPortal(contents, document.body);
}
