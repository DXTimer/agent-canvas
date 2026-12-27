import { LaunchProfileHeader } from "./ProviderProfileHeader";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import React from "react";
import { copyComposerAttachment } from "./composer-attachment-copy";
import { StatusNotice } from "../status/StatusCenter";
import type {
  ConversationAttachment,
  ConversationContext,
  ProviderCatalog,
} from "@agent-canvas/shared";
import { jsonRequest } from "../data/client-request";
import { CodingComposer, type ComposerAttachItem } from "./CodingComposer";
import { draftSubmission } from "./composer-state";

/* eslint-disable @typescript-eslint/no-explicit-any */
export function LaunchCodingComposer({
  v,
  footerActions,
  toolbar,
  attachItems,
  drawer,
}: {
  v: any;
  footerActions: React.ReactNode;
  toolbar?: React.ReactNode;
  attachItems?: ComposerAttachItem[];
  drawer?: React.ReactNode;
}) {
  // A workspace owns its draft across provider changes and page reloads.
  const scope = [v.composeHostId, v.composeContextId || v.composeProjectId].join(":");
  const legacyScope = [
    v.composeHostId,
    v.composeProviderInstanceId,
    v.composeContextId || v.composeProjectId,
  ].join(":");
  return (
    <ScopedLaunchComposer
      key={scope}
      scope={scope}
      legacyScope={legacyScope}
      v={v}
      footerActions={footerActions}
      toolbar={toolbar}
      attachItems={attachItems}
      drawer={drawer}
    />
  );
}
function ScopedLaunchComposer({
  v,
  scope,
  legacyScope,
  footerActions,
  toolbar,
  attachItems,
  drawer,
}: {
  v: any;
  scope: string;
  legacyScope: string;
  footerActions: React.ReactNode;
  toolbar?: React.ReactNode;
  attachItems?: ComposerAttachItem[];
  drawer?: React.ReactNode;
}) {
  const [draftId, setDraftId] = React.useState(() => {
    try {
      const previous =
        localStorage.getItem(`agent-canvas:launch-draft-id:${scope}`) ??
        localStorage.getItem(`agent-canvas:launch-draft-id:${legacyScope}`);
      if (previous) return previous;
    } catch {
      /* Storage optional. */
    }
    return crypto.randomUUID();
  });
  React.useEffect(() => {
    try {
      localStorage.setItem(`agent-canvas:launch-draft-id:${scope}`, draftId);
    } catch {
      /* Storage optional. */
    }
  }, [scope, draftId]);
  const [catalog, setCatalog] = React.useState<ProviderCatalog>();
  const [catalogError, setCatalogError] = React.useState("");
  const loadCatalog = React.useCallback(
    (id: string) => {
      const query = new URLSearchParams({
        hostId: v.composeHostId ?? "",
        ...(v.composeContextId ? { contextId: v.composeContextId } : {}),
      });
      return jsonRequest<ProviderCatalog>(
        `/api/provider-instances/${encodeURIComponent(id)}/conversation-catalog?${query}`,
      );
    },
    [v.composeHostId, v.composeContextId],
  );
  React.useEffect(() => {
    let disposed = false;
    setCatalog(undefined);
    if (!v.conversationAvailable) {
      setCatalog(undefined);
      return;
    }
    setCatalogError("");
    void loadCatalog(v.composeProviderInstanceId)
      .then((value) => {
        if (!disposed) setCatalog(value);
      })
      .catch((reason) => {
        if (!disposed) setCatalogError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => {
      disposed = true;
    };
  }, [loadCatalog, v.composeProviderInstanceId, v.conversationAvailable]);
  return (
    <VStack gap={2}>
      <HStack
        gap={2}
        wrap="wrap"
        vAlign="center"
        hAlign="between"
        aria-label="New chat configuration"
      >
        {footerActions}
        {v.composeProviders?.length > 0 && (
          <LaunchProfileHeader
            host={v.composeHost}
            contextId={v.composeContextId || undefined}
            active={v.composeProviderInstance}
            onSelect={v.selectComposeProvider}
            options={v.composeProviders}
          />
        )}
      </HStack>
      <CodingComposer
        draftKey={`launch:${scope}`}
        legacyDraftKey={`launch:${legacyScope}`}
        catalog={catalog}
        modelProvider={{
          id: JSON.stringify([v.composeHostId, v.composeProviderInstanceId]),
          label: v.composeProviderInstance?.label ?? "Current provider",
          kind: v.composeProviderInstance?.kind,
        }}
        externalText={v.cPrompt || undefined}
        extraToolbar={toolbar}
        attachItems={attachItems}
        extraDrawer={
          <>
            {catalogError && (
              <StatusNotice
                source="New session"
                status="warning"
                title="Provider options unavailable"
                description={catalogError}
              />
            )}
            {drawer}
          </>
        }
        sendLabel={v.startLabel}
        isDisabled={v.startDisabled}
        modelSelectionDisabled={false}
        placeholder="Describe the work…"
        searchContexts={
          v.conversationAvailable && v.composeContextId
            ? async (trigger, query) => {
                const params = new URLSearchParams({
                  hostId: v.composeHostId ?? "",
                  contextId: v.composeContextId,
                  query,
                });
                return (
                  await jsonRequest<{ contexts: ConversationContext[] }>(
                    `/api/conversation/drafts/${draftId}/${trigger === "@" ? "paths" : "pull-requests"}?${params}`,
                  )
                ).contexts;
              }
            : undefined
        }
        onDraftChange={(draft) => v.onStructuredDraft(draftSubmission(draft), draftId)}
        loadContextPreview={
          v.conversationAvailable && v.composeContextId
            ? (context, signal) => {
                const params = new URLSearchParams({
                  hostId: v.composeHostId ?? "",
                  contextId: v.composeContextId,
                  providerInstanceId: v.composeProviderInstanceId ?? "",
                  kind: context.kind,
                  path: context.path ?? "",
                });
                return jsonRequest(
                  `/api/conversation/drafts/${draftId}/context-preview?${params}`,
                  {
                    signal,
                    cache: "no-store",
                  },
                );
              }
            : undefined
        }
        upload={
          catalog?.capabilities?.attachments
            ? async (file) => {
                const query = new URLSearchParams({
                  name: file.name,
                  hostId: v.composeHostId ?? "",
                });
                return (
                  await jsonRequest<{ attachment: ConversationAttachment }>(
                    `/api/conversation/drafts/${draftId}/attachments?${query}`,
                    {
                      method: "POST",
                      body: file,
                      headers: { "content-type": file.type || "application/octet-stream" },
                    },
                  )
                ).attachment;
              }
            : undefined
        }
        copyAttachment={
          v.conversationAvailable
            ? (attachment) =>
                copyComposerAttachment(attachment, async (file) => {
                  const query = new URLSearchParams({
                    name: file.name,
                    hostId: v.composeHostId ?? "",
                  });
                  return (
                    await jsonRequest<{ attachment: ConversationAttachment }>(
                      `/api/conversation/drafts/${draftId}/attachments?${query}`,
                      {
                        method: "POST",
                        body: file,
                        headers: { "content-type": file.type || "application/octet-stream" },
                      },
                    )
                  ).attachment;
                })
            : undefined
        }
        onSubmit={async (input, _delivery, submissionId) => {
          if (!v.conversationAvailable) {
            if (
              input.attachments?.length ||
              input.contexts?.length ||
              input.model ||
              input.mode ||
              input.reasoningEffort ||
              input.serviceTier ||
              Object.keys(input.config ?? {}).length
            )
              throw new Error(
                "This host supports text messages only. Your rich draft is preserved.",
              );
            await v.startStructuredSession({ text: input.text }, "");
            return;
          }
          const attachments = await Promise.all(
            (input.attachments ?? []).map(async (attachment) => {
              if (!attachment.id)
                throw new Error("This attachment is unavailable. Attach the file again.");
              const path = attachment.url ? new URL(attachment.url, location.origin).pathname : "";
              const draftSource = /^\/api\/conversation\/drafts\/([^/]+)\/attachments\//.exec(path);
              const sessionSource = /^\/api\/sessions\/([^/]+)\/conversation\/attachments\//.exec(
                path,
              );
              const sourceScope = draftSource
                ? `draft:${decodeURIComponent(draftSource[1]!)}`
                : sessionSource
                  ? decodeURIComponent(sessionSource[1]!)
                  : `draft:${draftId}`;
              const query = new URLSearchParams({ hostId: v.composeHostId ?? "" });
              return (
                await jsonRequest<{ attachment: ConversationAttachment }>(
                  `/api/conversation/drafts/${submissionId}/attachments/${encodeURIComponent(attachment.id)}/copy?${query}`,
                  {
                    method: "POST",
                    body: JSON.stringify({ sourceScope }),
                    headers: { "content-type": "application/json" },
                  },
                )
              ).attachment;
            }),
          );
          const copiedIds = new Map(
            (input.attachments ?? []).map((attachment, index) => [
              attachment.id,
              attachments[index]!,
            ]),
          );
          const contexts = input.contexts?.map((context) => ({
            ...context,
            attachments: context.attachments?.map(
              (attachment) => copiedIds.get(attachment.id) ?? attachment,
            ),
          }));
          await v.startStructuredSession({ ...input, attachments, contexts }, submissionId);
          setDraftId(crypto.randomUUID());
        }}
      />
    </VStack>
  );
}
