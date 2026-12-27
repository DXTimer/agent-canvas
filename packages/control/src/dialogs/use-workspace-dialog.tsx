import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";

type WorkspaceDialogRequest = {
  title: string;
  description: string;
  confirmLabel: string;
  destructive?: boolean;
  field?: { label: string; defaultValue: string };
};

/** Async app dialogs work identically in browsers and WKWebView. */
export function useWorkspaceDialog() {
  const [request, setRequest] = useState<WorkspaceDialogRequest | null>(null);
  const resolve = useRef<((value: string | null) => void) | null>(null);
  useEffect(
    () => () => {
      resolve.current?.(null);
      resolve.current = null;
    },
    [],
  );
  const finish = useCallback((value: string | null) => {
    resolve.current?.(value);
    resolve.current = null;
    setRequest(null);
  }, []);
  const open = useCallback((next: WorkspaceDialogRequest) => {
    resolve.current?.(null);
    setRequest(next);
    return new Promise<string | null>((done) => {
      resolve.current = done;
    });
  }, []);
  return {
    open,
    element: request ? (
      <WorkspaceDialog key={request.title} request={request} finish={finish} />
    ) : null,
  };
}

function WorkspaceDialog({
  request,
  finish,
}: {
  request: WorkspaceDialogRequest;
  finish: (value: string | null) => void;
}) {
  const [value, setValue] = useState(request.field?.defaultValue ?? "");
  return (
    <Dialog
      isOpen
      width={520}
      purpose="form"
      onOpenChange={(open) => {
        if (!open) finish(null);
      }}
    >
      <VStack gap={0}>
        <DialogHeader
          title={request.title}
          onOpenChange={(open) => {
            if (!open) finish(null);
          }}
        />
        <VStack gap={3} padding={4}>
          <Text>{request.description}</Text>
          {request.field && (
            <TextInput label={request.field.label} value={value} onChange={setValue} hasAutoFocus />
          )}
        </VStack>
        <HStack gap={2} padding={4} hAlign="end">
          <Button label="Cancel" variant="secondary" onClick={() => finish(null)} />
          <Button
            label={request.confirmLabel}
            variant={request.destructive ? "destructive" : "primary"}
            onClick={() => finish(value)}
          />
        </HStack>
      </VStack>
    </Dialog>
  );
}
