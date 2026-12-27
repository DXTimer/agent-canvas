import { expect, test } from "bun:test";
import type {
  SourceDerivationState,
  SourceDerivationView,
  SourceDerivedResourceRecord,
  SourceRevisionResourceRecord,
} from "@agent-canvas/shared";
import { buildFilePreviewModel, safeFileName } from "./model";
import { collectPreviewResources } from "./resources";

const timestamp = "2026-07-29T00:00:00.000Z";
const sha256 = "a".repeat(64);

function revisionResource(
  overrides: Partial<SourceRevisionResourceRecord> = {},
): SourceRevisionResourceRecord {
  return {
    id: "original/resource",
    sourceRevisionId: "revision-1",
    blobSha256: sha256,
    role: "primary",
    fileName: "notes.txt",
    declaredMediaType: "text/plain",
    detectedMediaType: "text/plain",
    sizeBytes: 12,
    ordinal: 0,
    availability: "managed",
    createdAt: timestamp,
    ...overrides,
  };
}

function derivedResource(
  overrides: Partial<SourceDerivedResourceRecord> = {},
): SourceDerivedResourceRecord {
  return {
    id: "derived/resource",
    sourceDerivationId: "derivation-1",
    blobSha256: "b".repeat(64),
    role: "preview",
    mediaType: "text/plain",
    fileName: "notes.preview.txt",
    sizeBytes: 10,
    ordinal: 0,
    createdAt: timestamp,
    ...overrides,
  };
}

function derivation(
  state: SourceDerivationState,
  resources: SourceDerivedResourceRecord[] = [],
  errorCode?: string,
  processor = "bounded-text-preview",
): SourceDerivationView {
  return {
    derivation: {
      id: "derivation-1",
      sourceRevisionId: "revision-1",
      processor,
      processorVersion: "1",
      configurationHash: "config",
      inputManifestHash: "manifest",
      state,
      durability: "cache",
      errorCode,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    resources,
  };
}

test("uses resource-addressed content URLs and never exposes a generic blob URL", () => {
  const source = {
    sourceRevisionId: "revision-1",
    resources: [revisionResource()],
    derivations: [derivation("completed", [derivedResource()])],
  };
  const resources = collectPreviewResources(source);

  expect(resources.map((resource) => resource.contentUrl)).toEqual([
    "/api/source-revision-resources/original%2Fresource/content",
    "/api/source-derived-resources/derived%2Fresource/content",
  ]);
  expect(resources.every((resource) => !resource.contentUrl.includes(sha256))).toBe(true);
});

test("prefers a derived raster preview for SVG and keeps the active original download-only", () => {
  const model = buildFilePreviewModel({
    sourceRevisionId: "revision-1",
    resources: [
      revisionResource({
        fileName: "diagram.svg",
        declaredMediaType: "image/svg+xml",
        detectedMediaType: "image/svg+xml",
      }),
    ],
    derivations: [
      derivation(
        "completed",
        [
          derivedResource({
            id: "sanitized-preview",
            role: "preview",
            mediaType: "image/png",
            fileName: "diagram.png",
          }),
        ],
        undefined,
        "svg-safe-preview",
      ),
    ],
  });

  expect(model.family).toBe("image");
  if (model.family !== "image") throw new Error("Expected image model.");
  expect(model.requiresSanitizedDerivative).toBe(true);
  expect(model.image?.id).toBe("sanitized-preview");
  expect(model.primary?.inlineSafe).toBe(false);
  expect(model.download.href).toBe("/api/source-revision-resources/original%2Fresource/content");
});

test("does not inline media when declared and detected types disagree", () => {
  const model = buildFilePreviewModel({
    sourceRevisionId: "revision-1",
    resources: [
      revisionResource({
        fileName: "mislabelled.png",
        declaredMediaType: "image/png",
        detectedMediaType: "text/html",
      }),
    ],
  });

  expect(model.primary?.mediaType).toBe("text/html");
  expect(model.primary?.mediaTypeMismatch).toBe(true);
  expect(model.primary?.inlineSafe).toBe(false);
  expect(model.family).toBe("unknown");
});

test("builds text, JSON, and CSV models with bounded-text derivation requests", () => {
  const text = buildFilePreviewModel({
    sourceRevisionId: "revision-1",
    resources: [revisionResource({ fileName: "main.ts" })],
  });
  const json = buildFilePreviewModel({
    sourceRevisionId: "revision-1",
    resources: [
      revisionResource({
        fileName: "events.json",
        declaredMediaType: "application/json",
        detectedMediaType: "application/json",
      }),
    ],
  });
  const csv = buildFilePreviewModel({
    sourceRevisionId: "revision-1",
    resources: [
      revisionResource({
        fileName: "table.tsv",
        declaredMediaType: "text/tab-separated-values",
        detectedMediaType: "text/tab-separated-values",
      }),
    ],
  });

  expect(text).toMatchObject({
    family: "text",
    syntaxHint: "ts",
    recommendedDerivation: {
      processor: "bounded-text-preview",
      processorVersion: "1",
      durability: "cache",
    },
  });
  expect(json).toMatchObject({
    family: "json",
    recommendedDerivations: [
      { processor: "structured-table-sample" },
      { processor: "bounded-text-preview" },
    ],
  });
  expect(csv).toMatchObject({
    family: "csv",
    delimiter: "\t",
    recommendedDerivations: [
      { processor: "structured-table-sample" },
      { processor: "bounded-text-preview" },
    ],
  });
});

test("reports loading, regenerating, failed, quarantined, and unavailable enhancement states", () => {
  const source = {
    sourceRevisionId: "revision-1",
    resources: [
      revisionResource({
        declaredMediaType: "application/pdf",
        detectedMediaType: "application/pdf",
        fileName: "report.pdf",
      }),
    ],
  };
  expect(
    buildFilePreviewModel({ ...source, derivations: [derivation("queued")] }).enhancement.phase,
  ).toBe("loading");
  expect(
    buildFilePreviewModel(
      { ...source, derivations: [derivation("running")] },
      { operation: "regenerate" },
    ).enhancement.phase,
  ).toBe("regenerating");
  expect(
    buildFilePreviewModel({
      ...source,
      derivations: [derivation("failed", [], "processor_failed")],
    }).enhancement,
  ).toMatchObject({ phase: "failed", errorCode: "processor_failed", canRegenerate: true });
  expect(
    buildFilePreviewModel({
      ...source,
      derivations: [derivation("quarantined", [], "unsafe_output")],
    }).enhancement,
  ).toMatchObject({ phase: "failed", errorCode: "unsafe_output", canRegenerate: false });
  expect(buildFilePreviewModel(source).enhancement.phase).toBe("unavailable");
});

test("models PDF pages as resource-addressed derived images without treating the original as inline", () => {
  const model = buildFilePreviewModel({
    sourceRevisionId: "revision-1",
    resources: [
      revisionResource({
        fileName: "report.pdf",
        declaredMediaType: "application/pdf",
        detectedMediaType: "application/pdf",
      }),
    ],
    derivations: [
      derivation(
        "completed",
        [
          derivedResource({
            id: "page-2",
            role: "preview",
            mediaType: "image/webp",
            fileName: "page-2.webp",
            ordinal: 1,
          }),
          derivedResource({
            id: "page-1",
            role: "preview",
            mediaType: "image/webp",
            fileName: "page-1.webp",
            ordinal: 0,
          }),
        ],
        undefined,
        "pdf-page-preview",
      ),
      derivation(
        "completed",
        [
          derivedResource({
            id: "pdf-text",
            role: "extracted_text",
            mediaType: "text/plain",
            fileName: "report.txt",
            ordinal: 2,
          }),
        ],
        undefined,
        "pdf-safe-preview",
      ),
    ],
  });

  expect(model.family).toBe("pdf");
  if (model.family !== "pdf") throw new Error("Expected PDF model.");
  expect(model.pages.map((page) => page.id)).toEqual(["page-1", "page-2"]);
  expect(model.extractedText?.id).toBe("pdf-text");
  expect(model.isolatedViewerRequired).toBe(true);
  expect(model.primary?.inlineSafe).toBe(false);
});

test("recognizes Office sources and exposes the safe PDF plus bounded spreadsheet grid", () => {
  const model = buildFilePreviewModel({
    sourceRevisionId: "revision-1",
    resources: [
      revisionResource({
        fileName: "forecast.xlsx",
        declaredMediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        detectedMediaType: "application/zip",
      }),
    ],
    derivations: [
      derivation(
        "completed",
        [
          derivedResource({
            id: "office-pdf",
            role: "preview",
            mediaType: "application/pdf",
            fileName: "source.pdf",
          }),
          derivedResource({
            id: "office-grid",
            role: "table",
            mediaType: "text/csv",
            fileName: "source.csv",
          }),
        ],
        undefined,
        "office-safe-preview",
      ),
    ],
  });

  expect(model).toMatchObject({
    family: "office",
    officeKind: "spreadsheet",
    pdfPreview: {
      id: "office-pdf",
      contentUrl: "/api/source-derived-resources/office-pdf/content",
    },
    grid: {
      id: "office-grid",
      contentUrl: "/api/source-derived-resources/office-grid/content",
    },
    isolatedViewerRequired: true,
    recommendedDerivations: [{ processor: "office-safe-preview", processorVersion: "1" }],
  });
});

test("models range-capable audio and video resources with optional derivatives", () => {
  const audio = buildFilePreviewModel({
    sourceRevisionId: "revision-1",
    resources: [
      revisionResource({
        fileName: "interview.mp3",
        declaredMediaType: "audio/mpeg",
        detectedMediaType: "audio/mpeg",
      }),
    ],
    derivations: [
      derivation(
        "completed",
        [
          derivedResource({
            id: "media-metadata",
            role: "metadata",
            mediaType: "application/json",
          }),
        ],
        undefined,
        "media-metadata",
      ),
    ],
  });
  const video = buildFilePreviewModel({
    sourceRevisionId: "revision-1",
    resources: [
      revisionResource({
        fileName: "demo.mp4",
        declaredMediaType: "video/mp4",
        detectedMediaType: "video/mp4",
      }),
    ],
    derivations: [
      derivation(
        "completed",
        [
          derivedResource({
            id: "poster",
            role: "preview",
            mediaType: "image/jpeg",
          }),
        ],
        undefined,
        "media-poster",
      ),
    ],
  });

  expect(audio).toMatchObject({ family: "audio", audio: { inlineSafe: true } });
  if (audio.family !== "audio") throw new Error("Expected audio model.");
  expect(audio.metadata?.id).toBe("media-metadata");
  expect(audio.transcript).toBeUndefined();
  expect(video).toMatchObject({ family: "video", video: { inlineSafe: true } });
  if (video.family !== "video") throw new Error("Expected video model.");
  expect(video.poster?.id).toBe("poster");
});

test("builds sorted directory entries and an archive inventory without enabling extraction", () => {
  const directory = buildFilePreviewModel({
    sourceRevisionId: "revision-1",
    sourceKind: "directory",
    title: "Project files",
    resources: [
      revisionResource({
        id: "manifest",
        fileName: "manifest.json",
        declaredMediaType: "application/json",
        detectedMediaType: "application/json",
      }),
      revisionResource({
        id: "z-file",
        role: "attachment",
        fileName: "z.png",
        relativePath: "src/z.png",
        declaredMediaType: "image/png",
        detectedMediaType: "image/png",
        ordinal: 2,
      }),
      revisionResource({
        id: "a-file",
        role: "attachment",
        fileName: "a.txt",
        relativePath: "src/a.txt",
        ordinal: 1,
      }),
    ],
  });
  const archive = buildFilePreviewModel({
    sourceRevisionId: "revision-1",
    resources: [
      revisionResource({
        fileName: "bundle.zip",
        declaredMediaType: "application/zip",
        detectedMediaType: "application/zip",
      }),
    ],
    derivations: [
      derivation(
        "completed",
        [
          derivedResource({
            id: "inventory",
            role: "metadata",
            mediaType: "application/json",
          }),
        ],
        undefined,
        "archive-inventory",
      ),
    ],
  });

  expect(directory.family).toBe("directory");
  if (directory.family !== "directory") throw new Error("Expected directory model.");
  expect(directory.entries.map((entry) => entry.path)).toEqual(["src/a.txt", "src/z.png"]);
  expect(directory.recommendedDerivations).toEqual([
    {
      processor: "directory-manifest",
      processorVersion: "1",
      durability: "cache",
    },
    {
      processor: "directory-contact-sheet",
      processorVersion: "1",
      durability: "cache",
    },
  ]);
  expect(archive).toMatchObject({
    family: "archive",
    inventory: { id: "inventory" },
    automaticExtractionAllowed: false,
  });
});

test("falls back to a named, accessible download for unknown and unavailable bytes", () => {
  const unknown = buildFilePreviewModel({
    sourceRevisionId: "revision-1",
    resources: [
      revisionResource({
        fileName: "../unsafe\u0000.bin",
        declaredMediaType: "application/octet-stream",
        detectedMediaType: "application/octet-stream",
      }),
    ],
  });
  const unavailable = buildFilePreviewModel({
    sourceRevisionId: "revision-2",
    title: "remote.bin",
    resources: [
      revisionResource({
        blobSha256: undefined,
        availability: "connector_host_only",
        fileName: "remote.bin",
      }),
    ],
  });

  expect(unknown).toMatchObject({
    family: "unknown",
    fileName: "unsafe_.bin",
    download: {
      enabled: true,
      ariaLabel: "Download unsafe_.bin",
    },
    accessibility: {
      regionLabel: "unknown preview for unsafe_.bin",
    },
  });
  expect(unavailable.download).toMatchObject({
    enabled: false,
    reason: "Managed source bytes are unavailable.",
  });
  expect(safeFileName("folder\\report.pdf")).toBe("report.pdf");
});

test("recommendations exactly match every applicable T4a core processor identity", () => {
  const recommendations = (fileName: string, mediaType: string, sourceKind?: string) =>
    buildFilePreviewModel({
      sourceRevisionId: "revision-1",
      sourceKind,
      resources: [
        revisionResource({
          fileName,
          declaredMediaType: mediaType,
          detectedMediaType: mediaType,
        }),
      ],
    }).recommendedDerivations.map((request) => `${request.processor}@${request.processorVersion}`);

  expect(recommendations("photo.png", "image/png")).toEqual([
    "raster-thumbnail@1",
    "raster-thumbnail@1",
    "raster-thumbnail@1",
    "raster-metadata@1",
  ]);
  expect(recommendations("diagram.svg", "image/svg+xml")).toEqual([
    "svg-safe-preview@1",
    "svg-safe-preview@1",
    "svg-safe-preview@1",
  ]);
  expect(recommendations("notes.txt", "text/plain")).toEqual(["bounded-text-preview@1"]);
  expect(recommendations("events.json", "application/json")).toEqual([
    "structured-table-sample@1",
    "bounded-text-preview@1",
  ]);
  expect(recommendations("table.csv", "text/csv")).toEqual([
    "structured-table-sample@1",
    "bounded-text-preview@1",
  ]);
  expect(recommendations("report.pdf", "application/pdf")).toEqual([
    "pdf-page-preview@1",
    "pdf-safe-preview@1",
  ]);
  expect(
    recommendations(
      "brief.docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ),
  ).toEqual(["office-safe-preview@1"]);
  expect(recommendations("voice.mp3", "audio/mpeg")).toEqual([
    "media-waveform@1",
    "media-metadata@1",
  ]);
  expect(recommendations("demo.mp4", "video/mp4")).toEqual(["media-poster@1", "media-metadata@1"]);
  expect(recommendations("manifest.json", "application/json", "directory")).toEqual([
    "directory-manifest@1",
  ]);
  expect(recommendations("bundle.zip", "application/zip")).toEqual(["archive-inventory@1"]);
  expect(recommendations("binary.dat", "application/octet-stream")).toEqual(["generic-metadata@1"]);
});

test("recommends all adaptive image preview tiers", () => {
  const model = buildFilePreviewModel({
    sourceRevisionId: "revision-1",
    resources: [
      revisionResource({
        fileName: "photo.png",
        declaredMediaType: "image/png",
        detectedMediaType: "image/png",
      }),
    ],
  });

  expect(
    model.recommendedDerivations
      .filter((request) => request.processor === "raster-thumbnail")
      .map((request) => request.configuration),
  ).toEqual([{ maximumDimension: 640 }, { maximumDimension: 1280 }, { maximumDimension: 2560 }]);
});
