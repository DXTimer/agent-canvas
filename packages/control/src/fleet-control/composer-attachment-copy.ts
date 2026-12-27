import type { ConversationAttachment } from "@agent-canvas/shared";
import { COMPOSER_LIMITS } from "@agent-canvas/shared";

/** Parse only Canvas-owned preview routes; no clipboard URL is fetched directly. */
export function composerAttachmentSource(attachment: ConversationAttachment) {
  if (!attachment.id || !attachment.url)
    throw new Error("Attach this file again; its source is unavailable.");
  const url = new URL(attachment.url, location.origin);
  if (url.origin !== location.origin)
    throw new Error("Attach this file again in this Canvas host.");
  const draft = /^\/api\/conversation\/drafts\/([^/]+)\/attachments\/([^/]+)$/.exec(url.pathname);
  const session = /^\/api\/sessions\/([^/]+)\/conversation\/attachments\/([^/]+)$/.exec(
    url.pathname,
  );
  const source = draft ?? session;
  if (!source || decodeURIComponent(source[2]!) !== attachment.id)
    throw new Error("Attach this file again; its source is unavailable.");
  return {
    sourceScope: `${draft ? "draft:" : ""}${decodeURIComponent(source[1]!)}`,
    ...(url.searchParams.get("hostId") ? { sourceHostId: url.searchParams.get("hostId")! } : {}),
  };
}
export async function copyComposerAttachment(
  attachment: ConversationAttachment,
  upload: (file: File) => Promise<ConversationAttachment>,
) {
  composerAttachmentSource(attachment);
  const limit =
    attachment.type === "resource" ? COMPOSER_LIMITS.fileBytes : COMPOSER_LIMITS.imageBytes;
  if (attachment.sizeBytes !== undefined && attachment.sizeBytes > limit)
    throw new Error("Attachment exceeds the upload limit.");
  const response = await fetch(attachment.url!, { credentials: "same-origin", redirect: "error" });
  if (!response.ok) throw new Error("The copied attachment is unavailable. Attach the file again.");
  if (Number(response.headers.get("content-length")) > limit)
    throw new Error("Attachment exceeds the upload limit.");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("The copied attachment is empty. Attach the file again.");
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let bytes = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        throw new Error("Attachment exceeds the upload limit.");
      }
      chunks.push(new Uint8Array(part.value));
    }
  } finally {
    reader.releaseLock();
  }
  return upload(
    new File(chunks, attachment.name ?? "copied-attachment", {
      type:
        attachment.mimeType ?? response.headers.get("content-type") ?? "application/octet-stream",
    }),
  );
}
