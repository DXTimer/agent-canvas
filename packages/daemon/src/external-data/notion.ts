import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { basename } from "node:path";
import type {
  CaptureNotionPageRequest,
  CaptureSourceResponse,
  DataConnectionRecord,
  SearchNotionRequest,
  SearchNotionResponse,
} from "@agent-canvas/shared";
import type { CapturedRepresentation } from "./capture-store";
import type { createCaptureStore } from "./capture-store";

const NOTION_API_ORIGIN = "https://api.notion.com";
const NOTION_API_VERSION = "2026-03-11";

type NotionPage = {
  id: string;
  url?: string;
  last_edited_time?: string;
  properties?: Record<string, unknown>;
  [key: string]: unknown;
};

type NotionMarkdown = {
  id: string;
  markdown: string;
  truncated: boolean;
  unknown_block_ids: string[];
};

type NotionSearch = {
  results: NotionPage[];
  has_more: boolean;
  next_cursor?: string | null;
};

export type NotionTransport = {
  retrievePage: (token: string, pageId: string, signal?: AbortSignal) => Promise<NotionPage>;
  retrieveMarkdown: (
    token: string,
    pageId: string,
    includeTranscript: boolean,
    signal?: AbortSignal,
  ) => Promise<NotionMarkdown>;
  search: (
    token: string,
    input: { query?: string; cursor?: string; pageSize: number },
    signal?: AbortSignal,
  ) => Promise<NotionSearch>;
  downloadAttachment: (
    url: string,
    maxBytes: number,
    signal?: AbortSignal,
  ) => Promise<{ bytes: Uint8Array; mediaType: string; fileName: string }>;
};

export function createNotionConnector({
  getConnection,
  resolveCredential,
  captureStore,
  localHostId,
  transport = createNotionTransport(),
}: {
  getConnection: (id: string) => DataConnectionRecord | undefined;
  resolveCredential: (id: string) => string | undefined | Promise<string | undefined>;
  captureStore: ReturnType<typeof createCaptureStore>;
  localHostId: string;
  transport?: NotionTransport;
}) {
  const connectionAndToken = async (connectionId: string, allowError = false) => {
    const connection = getConnection(connectionId);
    if (!connection) throw new Error(`Unknown data connection: ${connectionId}`);
    if (connection.kind !== "notion") throw new Error(`Connection ${connection.id} is not Notion.`);
    if (connection.connectorHostId !== localHostId) {
      throw new Error(`Notion access must run on connector host ${connection.connectorHostId}.`);
    }
    if (connection.status !== "active" && !(allowError && connection.status === "error"))
      throw new Error(`Data connection is not active: ${connection.id}`);
    const token = await resolveCredential(connection.id);
    if (!token) throw new Error(`Notion credential is not bound: ${connection.id}`);
    return { connection, token };
  };

  const search = async (request: SearchNotionRequest): Promise<SearchNotionResponse> => {
    const { token } = await connectionAndToken(request.connectionId);
    const pageSize = boundedInteger(request.pageSize, 50, 1, 100, "Notion page size");
    const result = await transport.search(token, {
      query: request.query?.trim() || undefined,
      cursor: request.cursor,
      pageSize,
    });
    const items = result.results
      .filter((item) => item && item.id)
      .map((item) => ({
        externalId: item.id,
        externalUrl: item.url,
        kind: "notion-page",
        title: notionPageTitle(item),
        sourceUpdatedAt: item.last_edited_time,
      }));
    captureStore.persistDiscovery(request.connectionId, items);
    return {
      items,
      nextCursor: result.next_cursor ?? undefined,
      hasMore: Boolean(result.has_more),
    };
  };

  const capturePage = async (
    request: CaptureNotionPageRequest,
    signal?: AbortSignal,
  ): Promise<CaptureSourceResponse> => {
    const { connection, token } = await connectionAndToken(request.connectionId);
    const pageId = normalizedNotionId(request.pageId);
    const maxBytes = boundedInteger(
      request.maxBytes,
      32 * 1024 * 1024,
      1_024,
      64 * 1024 * 1024,
      "Notion capture byte limit",
    );
    const [page, markdown] = await Promise.all([
      transport.retrievePage(token, pageId, signal),
      transport.retrieveMarkdown(token, pageId, Boolean(request.includeTranscript), signal),
    ]);
    const markdownBytes = new TextEncoder().encode(markdown.markdown);
    if (markdownBytes.byteLength > maxBytes) {
      throw new Error(`Notion page Markdown exceeds ${maxBytes} bytes.`);
    }
    const metadataBytes = new TextEncoder().encode(JSON.stringify(sanitizeNotionPage(page)));
    const representations: CapturedRepresentation[] = [
      {
        bytes: markdownBytes,
        mediaType: "text/markdown",
        fileName: "page.md",
        role: "primary",
      },
      {
        bytes: metadataBytes,
        mediaType: "application/json",
        fileName: "page-metadata.json",
        role: "data",
      },
    ];
    let totalBytes = representations.reduce((sum, item) => sum + (item.bytes?.byteLength ?? 0), 0);
    if (totalBytes > maxBytes) {
      throw new Error(`Notion page snapshot exceeds ${maxBytes} bytes.`);
    }
    const attachmentFailures: Array<{ url: string; error: string }> = [];
    if (request.includeAttachments) {
      for (const attachment of notionAttachmentUrls(markdown.markdown).slice(0, 20)) {
        try {
          const remaining = maxBytes - totalBytes;
          if (remaining <= 0) throw new Error("Capture byte limit reached.");
          const downloaded = await transport.downloadAttachment(attachment.url, remaining, signal);
          totalBytes += downloaded.bytes.byteLength;
          representations.push({
            bytes: downloaded.bytes,
            mediaType: downloaded.mediaType,
            fileName: downloaded.fileName || attachment.fileName,
            role: attachment.kind === "image" ? "preview" : "attachment",
          });
        } catch (error) {
          signal?.throwIfAborted();
          attachmentFailures.push({
            url: safeAttachmentReference(attachment.url),
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    const title = boundedTitle(request.title ?? notionPageTitle(page), "Untitled Notion page");
    const markdownHash = createHash("sha256").update(markdownBytes).digest("hex");
    return captureStore.persist({
      connectionId: connection.id,
      externalId: page.id || pageId,
      externalUrl: page.url,
      kind: "notion-page",
      title,
      externalRevision: `${page.last_edited_time ?? "unknown"}:${markdownHash}`,
      sourceUpdatedAt: page.last_edited_time,
      metadata: {
        summary: `Notion page ${title}${markdown.truncated ? " (truncated)" : ""}`,
        provider: "notion",
        sourcePageId: page.id || pageId,
        sourceUpdatedAt: page.last_edited_time,
        truncated: Boolean(markdown.truncated),
        unknownBlockIds: markdown.unknown_block_ids ?? [],
        attachmentsRequested: Boolean(request.includeAttachments),
        attachmentsCaptured: Math.max(0, representations.length - 2),
        attachmentFailures,
        apiVersion: NOTION_API_VERSION,
      },
      representations,
      trustLevel: "untrusted_external",
      sensitivity: request.sensitivity ?? "internal",
      canvasId: request.canvasId,
      position: request.position,
    });
  };

  const validateConnection = async (id: string) => {
    const { token } = await connectionAndToken(id, true);
    await transport.search(token, { pageSize: 1 });
    return { ok: true as const, detail: "Notion search access succeeded." };
  };

  return { search, capturePage, validateConnection };
}

export function createNotionTransport(): NotionTransport {
  return {
    retrievePage: (token, pageId, signal) =>
      notionJson(token, `/v1/pages/${encodeURIComponent(pageId)}`, { signal }),
    retrieveMarkdown: (token, pageId, includeTranscript, signal) =>
      notionJson(
        token,
        `/v1/pages/${encodeURIComponent(pageId)}/markdown?include_transcript=${includeTranscript}`,
        { signal },
      ),
    search: (token, input, signal) =>
      notionJson(token, "/v1/search", {
        method: "POST",
        signal,
        body: JSON.stringify({
          query: input.query,
          start_cursor: input.cursor,
          page_size: input.pageSize,
          filter: { property: "object", value: "page" },
          sort: { direction: "descending", timestamp: "last_edited_time" },
        }),
      }),
    downloadAttachment: safeDownload,
  };
}

async function notionJson<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const url = `${NOTION_API_ORIGIN}${path}`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await fetch(url, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        "notion-version": NOTION_API_VERSION,
        "content-type": "application/json",
        ...Object.fromEntries(new Headers(init.headers).entries()),
      },
      signal: init.signal
        ? AbortSignal.any([init.signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000),
    });
    if (response.ok) return readBoundedJsonResponse<T>(response, 8 * 1024 * 1024);
    if (response.status === 429 && attempt < 2) {
      const retrySeconds = Math.min(
        Math.max(Number(response.headers.get("retry-after") ?? 1), 0),
        10,
      );
      await response.body?.cancel();
      await delay(
        retrySeconds * 1_000,
        undefined,
        init.signal ? { signal: init.signal } : undefined,
      );
      continue;
    }
    const providerCode = await notionErrorCode(response);
    throw new Error(
      `Notion API request failed (${response.status})${providerCode ? `: ${providerCode}` : ""}.`,
    );
  }
  throw new Error("Notion API retry limit reached.");
}

async function safeDownload(
  input: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; mediaType: string; fileName: string }> {
  let url = new URL(input);
  for (let redirects = 0; redirects <= 3; redirects += 1) {
    await assertPublicHttpsUrl(url);
    const response = await fetch(url, {
      redirect: "manual",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location || redirects === 3)
        throw new Error("Notion attachment redirect limit reached.");
      url = new URL(location, url);
      continue;
    }
    if (!response.ok) throw new Error(`Notion attachment download failed (${response.status}).`);
    const declaredSize = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
      await response.body?.cancel();
      throw new Error(`Notion attachment exceeds ${maxBytes} bytes.`);
    }
    const bytes = await readBoundedBody(response, maxBytes);
    return {
      bytes,
      mediaType: response.headers.get("content-type")?.split(";")[0] ?? "application/octet-stream",
      fileName: decodeURIComponent(basename(url.pathname)) || "attachment",
    };
  }
  throw new Error("Notion attachment download failed.");
}

export async function readBoundedBody(response: Response, maxBytes: number) {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error(`Notion response exceeds ${maxBytes} bytes.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function readBoundedJsonResponse<T>(response: Response, maxBytes: number): Promise<T> {
  const bytes = await readBoundedBody(response, maxBytes);
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

async function notionErrorCode(response: Response) {
  try {
    const body = await readBoundedJsonResponse<{ code?: unknown }>(response, 64 * 1024);
    return typeof body.code === "string" && /^[a-z0-9_]{1,80}$/i.test(body.code)
      ? body.code
      : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeNotionPage(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeNotionPage);
  if (!value || typeof value !== "object") return value;
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "url" && typeof child === "string") {
      result[key] = stripEphemeralUrlCredentials(child);
    } else {
      result[key] = sanitizeNotionPage(child);
    }
  }
  return result;
}

function stripEphemeralUrlCredentials(value: string) {
  try {
    const url = new URL(value);
    const signed = [...url.searchParams.keys()].some((key) =>
      /^(x-amz-|signature$|token$|expires$|policy$|key-pair-id$)/i.test(key),
    );
    if (!signed) return value;
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return value;
  }
}

async function assertPublicHttpsUrl(url: URL) {
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("Notion attachments must use credential-free HTTPS URLs.");
  }
  const addresses = await lookup(url.hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) {
    throw new Error("Notion attachment URL resolves to a private or local address.");
  }
}

function isPrivateAddress(address: string) {
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number);
    return (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  const normalized = address.toLowerCase();
  return (
    normalized === "::1" ||
    normalized === "::" ||
    normalized.startsWith("fc") ||
    normalized.startsWith("fd") ||
    normalized.startsWith("fe8") ||
    normalized.startsWith("fe9") ||
    normalized.startsWith("fea") ||
    normalized.startsWith("feb")
  );
}

function notionPageTitle(page: NotionPage) {
  for (const property of Object.values(page.properties ?? {})) {
    if (!property || typeof property !== "object") continue;
    const record = property as Record<string, unknown>;
    if (record.type !== "title" || !Array.isArray(record.title)) continue;
    const title = record.title
      .map((part) =>
        part && typeof part === "object" && "plain_text" in part
          ? String((part as { plain_text: unknown }).plain_text)
          : "",
      )
      .join("")
      .trim();
    if (title) return title;
  }
  return "Untitled Notion page";
}

function notionAttachmentUrls(markdown: string) {
  const results: Array<{ url: string; kind: string; fileName: string }> = [];
  const pattern = /<(file|image|video|audio|pdf)\b[^>]*\bsrc="([^"]+)"[^>]*>/gi;
  for (const match of markdown.matchAll(pattern)) {
    try {
      const url = new URL(match[2]);
      if (url.protocol !== "https:") continue;
      results.push({
        url: url.toString(),
        kind: match[1].toLowerCase(),
        fileName: decodeURIComponent(basename(url.pathname)) || "attachment",
      });
    } catch {
      // Ignore malformed attachment references while preserving the source Markdown.
    }
  }
  return results;
}

function safeAttachmentReference(value: string) {
  const url = new URL(value);
  return `${url.origin}${url.pathname}`;
}

function normalizedNotionId(value: string) {
  const raw = value.trim().replaceAll("-", "");
  if (!/^[a-f0-9]{32}$/i.test(raw)) throw new Error("Invalid Notion page id.");
  return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20)}`.toLowerCase();
}

function boundedInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  label: string,
) {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < minimum || resolved > maximum) {
    throw new Error(`${label} must be between ${minimum} and ${maximum}.`);
  }
  return resolved;
}

function boundedTitle(value: string, fallback: string) {
  const title = value.trim() || fallback;
  if (title.length > 200) throw new Error("Notion page title exceeds 200 characters.");
  return title;
}
