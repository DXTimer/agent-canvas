import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  SourceDerivedResourceRecord,
  SourceRevisionResourceRecord,
} from "@agent-canvas/shared";
import { fetchPreviewBlob, fetchPreviewText } from "./content-loader";
import { buildFilePreviewModel } from "./model";
import { coreFilePreviewRendererRegistry, FilePreviewRenderer } from "./renderers";
import type { FilePreviewResource, FilePreviewSource } from "./types";

const timestamp = "2026-07-29T00:00:00.000Z";

function resource(
  fileName: string,
  mediaType: string,
  overrides: Partial<SourceRevisionResourceRecord> = {},
): SourceRevisionResourceRecord {
  return {
    id: `original-${fileName}`,
    sourceRevisionId: "revision-1",
    blobSha256: "a".repeat(64),
    role: "primary",
    fileName,
    declaredMediaType: mediaType,
    detectedMediaType: mediaType,
    sizeBytes: 20,
    ordinal: 0,
    availability: "managed",
    createdAt: timestamp,
    ...overrides,
  };
}

function derived(processor: string, role: string, mediaType: string, id: string) {
  const output: SourceDerivedResourceRecord = {
    id,
    sourceDerivationId: `derivation-${processor}`,
    blobSha256: "b".repeat(64),
    role,
    mediaType,
    fileName: `${id}.preview`,
    sizeBytes: 10,
    ordinal: 0,
    createdAt: timestamp,
  };
  return {
    derivation: {
      id: output.sourceDerivationId,
      sourceRevisionId: "revision-1",
      processor,
      processorVersion: "1",
      configurationHash: "config",
      inputManifestHash: "manifest",
      state: "completed" as const,
      durability: "cache" as const,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    resources: [output],
  };
}

function model(source: FilePreviewSource) {
  return buildFilePreviewModel(source);
}

test("core renderer registry covers every modeled family", () => {
  expect(coreFilePreviewRendererRegistry.registrations.map((entry) => entry.family).sort()).toEqual(
    [
      "archive",
      "audio",
      "csv",
      "directory",
      "image",
      "json",
      "office",
      "pdf",
      "text",
      "unknown",
      "video",
    ],
  );
});

test("text renderer selects safe Markdown and syntax-aware presentation modes", () => {
  const markdown = model({
    sourceRevisionId: "revision-1",
    resources: [resource("notes.md", "text/markdown")],
  });
  const syntax = model({
    sourceRevisionId: "revision-1",
    resources: [resource("worker.ts", "text/plain")],
  });

  expect(renderToStaticMarkup(<FilePreviewRenderer model={markdown} />)).toContain(
    'data-preview-kind="markdown"',
  );
  expect(renderToStaticMarkup(<FilePreviewRenderer model={syntax} />)).toContain(
    'data-preview-kind="syntax"',
  );
});

test("every family renders an accessible region and safe original download fallback", () => {
  const sources: FilePreviewSource[] = [
    { sourceRevisionId: "revision-1", resources: [resource("photo.png", "image/png")] },
    { sourceRevisionId: "revision-1", resources: [resource("notes.txt", "text/plain")] },
    {
      sourceRevisionId: "revision-1",
      resources: [resource("events.json", "application/json")],
    },
    { sourceRevisionId: "revision-1", resources: [resource("table.csv", "text/csv")] },
    { sourceRevisionId: "revision-1", resources: [resource("report.pdf", "application/pdf")] },
    {
      sourceRevisionId: "revision-1",
      resources: [
        resource(
          "forecast.xlsx",
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ),
      ],
    },
    { sourceRevisionId: "revision-1", resources: [resource("voice.mp3", "audio/mpeg")] },
    { sourceRevisionId: "revision-1", resources: [resource("demo.mp4", "video/mp4")] },
    {
      sourceRevisionId: "revision-1",
      sourceKind: "directory",
      title: "Folder",
      resources: [
        resource("manifest.json", "application/json"),
        resource("readme.txt", "text/plain", {
          id: "directory-entry",
          role: "attachment",
          relativePath: "docs/readme.txt",
          ordinal: 1,
        }),
      ],
    },
    { sourceRevisionId: "revision-1", resources: [resource("bundle.zip", "application/zip")] },
    {
      sourceRevisionId: "revision-1",
      resources: [resource("binary.dat", "application/octet-stream")],
    },
  ];

  for (const source of sources) {
    const previewModel = model(source);
    const markup = renderToStaticMarkup(<FilePreviewRenderer model={previewModel} />);
    expect(markup).toContain(`<section aria-label="${previewModel.accessibility.regionLabel}"`);
    expect(markup).toContain("Download original");
    expect(markup).not.toContain("/api/content/blobs/");
    expect(coreFilePreviewRendererRegistry.resolve(previewModel)).toBeDefined();
  }
});

test("PDF renders only derived page images while Office prepares only the isolated converted PDF", () => {
  const pdf = model({
    sourceRevisionId: "revision-1",
    resources: [resource("report.pdf", "application/pdf")],
    derivations: [derived("pdf-page-preview", "preview", "image/png", "pdf-page")],
  });
  const office = model({
    sourceRevisionId: "revision-1",
    resources: [
      resource("brief.docx", "application/zip", {
        declaredMediaType:
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      }),
    ],
    derivations: [derived("office-safe-preview", "preview", "application/pdf", "office-pdf")],
  });
  const pdfMarkup = renderToStaticMarkup(<FilePreviewRenderer model={pdf} />);
  const officeMarkup = renderToStaticMarkup(<FilePreviewRenderer model={office} />);

  expect(pdfMarkup).toContain('src="/api/source-derived-resources/pdf-page/content"');
  expect(pdfMarkup).not.toContain("<iframe");
  expect(officeMarkup).toContain("Preparing the isolated converted PDF preview");
  expect(officeMarkup).not.toContain("<iframe");
  expect(officeMarkup).not.toContain(`src="/api/source-revision-resources/`);
});

test("PDF.js, waveform, and directory virtualization are progressive fallbacks", () => {
  const pdf = model({
    sourceRevisionId: "revision-1",
    resources: [resource("report.pdf", "application/pdf")],
  });
  const audio = model({
    sourceRevisionId: "revision-1",
    resources: [resource("voice.mp3", "audio/mpeg")],
    derivations: [derived("media-waveform", "preview", "application/json", "waveform")],
  });
  const directory = model({
    sourceRevisionId: "revision-1",
    sourceKind: "directory",
    title: "Large folder",
    resources: [
      resource("manifest.json", "application/vnd.agent-canvas.directory+json"),
      ...Array.from({ length: 60 }, (_, index) =>
        resource(`file-${index}.txt`, "text/plain", {
          id: `directory-entry-${index}`,
          role: "attachment",
          relativePath: `docs/file-${index}.txt`,
          ordinal: index + 1,
        }),
      ),
    ],
  });

  expect(renderToStaticMarkup(<FilePreviewRenderer model={pdf} />)).toContain(
    "PDF.js first-page preview of report.pdf",
  );
  expect(renderToStaticMarkup(<FilePreviewRenderer model={audio} />)).toContain(
    "Interactive waveform of voice.mp3",
  );
  expect(renderToStaticMarkup(<FilePreviewRenderer model={directory} />)).toContain(
    "Files in manifest.json",
  );
});

test("media controls expose transcript absence and use resource-addressed playback/posters", () => {
  const audio = model({
    sourceRevisionId: "revision-1",
    resources: [resource("voice.mp3", "audio/mpeg")],
  });
  const video = model({
    sourceRevisionId: "revision-1",
    resources: [resource("demo.mp4", "video/mp4")],
    derivations: [derived("media-poster", "preview", "image/jpeg", "poster")],
  });
  const audioMarkup = renderToStaticMarkup(<FilePreviewRenderer model={audio} />);
  const videoMarkup = renderToStaticMarkup(<FilePreviewRenderer model={video} />);

  expect(audioMarkup).toContain('aria-label="Audio preview of voice.mp3"');
  expect(audioMarkup).toContain("No transcript is available.");
  expect(videoMarkup).toContain('aria-label="Video preview of demo.mp4"');
  expect(videoMarkup).toContain("No captions or transcript are available.");
  expect(videoMarkup).toContain('poster="/api/source-derived-resources/poster/content"');
});

test("derivation controls expose each exact processor recommendation", () => {
  const pdf = model({
    sourceRevisionId: "revision-1",
    resources: [resource("report.pdf", "application/pdf")],
  });
  const requested: string[] = [];
  const markup = renderToStaticMarkup(
    <FilePreviewRenderer
      model={pdf}
      onRequestDerivation={(request) => requested.push(request.processor)}
    />,
  );

  expect(markup).toContain("Pdf Page Preview for report.pdf");
  expect(markup).toContain("Pdf Safe Preview for report.pdf");
  expect(pdf.recommendedDerivations.map((request) => request.processor)).toEqual([
    "pdf-page-preview",
    "pdf-safe-preview",
  ]);
  expect(requested).toEqual([]);
});

test("bounded content loader sends an exact range and refuses active resources", async () => {
  const calls: Array<{ input: string; init?: RequestInit }> = [];
  const safe = {
    id: "text",
    kind: "revision",
    role: "primary",
    fileName: "notes.txt",
    mediaType: "text/plain",
    mediaTypeMismatch: false,
    sizeBytes: 100,
    ordinal: 0,
    contentUrl: "/api/source-revision-resources/text/content",
    inlineSafe: true,
    fetchSafe: true,
  } satisfies FilePreviewResource;
  const result = await fetchPreviewText(safe, {
    maximumBytes: 32,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ input: String(input), init });
      return new Response("bounded", {
        status: 206,
        headers: { "content-range": "bytes 0-6/100" },
      });
    }) as typeof fetch,
  });

  expect(result).toEqual({ text: "bounded", truncated: true });
  expect(calls[0]?.init).toMatchObject({
    cache: "force-cache",
    credentials: "same-origin",
    headers: { range: "bytes=0-31" },
  });
  await expect(fetchPreviewText({ ...safe, fetchSafe: false })).rejects.toThrow(
    "not safe for structured preview",
  );
});

test("converted PDF loader retypes attachment bytes and enforces the document byte bound", async () => {
  const pdf = {
    id: "office-pdf",
    kind: "derived",
    role: "preview",
    fileName: "source.pdf",
    mediaType: "application/pdf",
    mediaTypeMismatch: false,
    sizeBytes: 7,
    ordinal: 0,
    contentUrl: "/api/source-derived-resources/office-pdf/content",
    inlineSafe: false,
    fetchSafe: true,
  } satisfies FilePreviewResource;
  const blob = await fetchPreviewBlob(pdf, {
    fetch: (async () =>
      new Response("pdfdata", {
        headers: {
          "content-length": "7",
          "content-type": "application/octet-stream",
          "content-disposition": "attachment",
        },
      })) as unknown as typeof fetch,
  });

  expect(blob.type).toBe("application/pdf");
  expect(blob.size).toBe(7);
  await expect(fetchPreviewBlob({ ...pdf, sizeBytes: 100 }, { maximumBytes: 10 })).rejects.toThrow(
    "exceeds its byte limit",
  );
});

test("active HTML stays in the unknown download-only renderer", () => {
  const active = model({
    sourceRevisionId: "revision-1",
    resources: [resource("page.html", "text/html")],
  });
  const markup = renderToStaticMarkup(<FilePreviewRenderer model={active} />);

  expect(active.family).toBe("unknown");
  expect(markup).toContain("Active content is download-only");
  expect(markup).not.toContain("<iframe");
  expect(markup).not.toContain("<img");
});
