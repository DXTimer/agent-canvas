import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DerivativeProcessorInput } from "./types";
import { createCoreDerivativeProcessors } from "./processors";
import { rasterMetadataProcessor } from "./processors/raster";
import {
  archiveInventoryProcessor,
  directoryContactSheetProcessor,
  mediaWaveformProcessor,
  officeSafePreviewProcessor,
  rasterThumbnailProcessor,
  svgSafePreviewProcessor,
} from "./processors/sandboxed";
import { structuredTableSampleProcessor } from "./processors/text";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("core derivative processor identities are stable and unique", () => {
  const processors = createCoreDerivativeProcessors();

  expect(processors.map((processor) => `${processor.id}@${processor.version}`)).toEqual([
    "generic-metadata@1",
    "bounded-text-preview@1",
    "structured-table-sample@1",
    "raster-metadata@1",
    "raster-thumbnail@1",
    "svg-safe-preview@1",
    "pdf-safe-preview@1",
    "pdf-page-preview@1",
    "office-safe-preview@1",
    "media-metadata@1",
    "media-poster@1",
    "media-waveform@1",
    "directory-contact-sheet@1",
    "directory-manifest@1",
    "archive-inventory@1",
  ]);
  expect(new Set(processors.map((processor) => processor.id)).size).toBe(processors.length);
  expect(processors.some((processor) => processor.isolation === "bounded_process")).toBe(true);
});

test("bounded safe processors derive metadata from real raster and CSV fixtures", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-processor-fixture-"));
  roots.push(root);
  const png = join(root, "fixture.png");
  // A valid 1x1 RGBA PNG header and IHDR chunk; metadata processing stops before image decoding.
  await writeFile(
    png,
    Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex"),
  );
  const csv = join(root, "fixture.csv");
  await writeFile(csv, "name,score\nAda,10\nGrace,20\n");

  const raster = await rasterMetadataProcessor.process(
    processorInput(png, "image/png", "fixture.png"),
  );
  expect(
    JSON.parse(
      new TextDecoder().decode("bytes" in raster[0]! ? raster[0].bytes : new Uint8Array()),
    ),
  ).toMatchObject({
    format: "png",
    width: 1,
    height: 1,
  });
  const table = await structuredTableSampleProcessor.process(
    processorInput(csv, "text/csv", "fixture.csv"),
  );
  expect(
    JSON.parse(new TextDecoder().decode("bytes" in table[0]! ? table[0].bytes : new Uint8Array())),
  ).toMatchObject({
    format: "csv",
    columns: ["name", "score"],
    rowCountSampled: 2,
  });
});

test("raster thumbnails honor the configured adaptive preview tier", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-raster-tier-fixture-"));
  roots.push(root);
  const source = join(root, "photo.png");
  const outputDirectory = join(root, "outputs");
  await mkdir(outputDirectory);
  await writeFile(source, "png");
  const calls: Array<{ executable: string; args: string[] }> = [];

  const outputs = await rasterThumbnailProcessor.process({
    ...processorInput(source, "image/png", "photo.png"),
    outputDirectory,
    configuration: {
      maximumDimension: 1280,
      tools: { rasterizer: "/usr/bin/magick" },
      toolDigests: { rasterizer: "a".repeat(64) },
    },
    runSandboxedProcess: async (request) => {
      calls.push({ executable: request.executable, args: request.args });
      return { stdout: new Uint8Array(), stderr: new Uint8Array() };
    },
  });

  expect(outputs).toEqual([
    {
      role: "preview",
      mediaType: "image/png",
      fileName: "photo.thumbnail-1280.png",
      path: join(outputDirectory, "photo.thumbnail-1280.png"),
    },
  ]);
  expect(calls[0]?.args).toContain("1280x1280>");
});

test("SVG previews stay rasterized and honor the configured adaptive preview tier", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-svg-tier-fixture-"));
  roots.push(root);
  const source = join(root, "diagram.svg");
  const outputDirectory = join(root, "outputs");
  await mkdir(outputDirectory);
  await writeFile(source, "<svg/>");
  const calls: Array<{ executable: string; args: string[] }> = [];

  const outputs = await svgSafePreviewProcessor.process({
    ...processorInput(source, "image/svg+xml", "diagram.svg"),
    outputDirectory,
    configuration: {
      maximumDimension: 2560,
      tools: { svgRasterizer: "/usr/bin/rsvg-convert" },
      toolDigests: { svgRasterizer: "a".repeat(64) },
    },
    runSandboxedProcess: async (request) => {
      calls.push({ executable: request.executable, args: request.args });
      return { stdout: new Uint8Array(), stderr: new Uint8Array() };
    },
  });

  expect(outputs).toEqual([
    {
      role: "preview",
      mediaType: "image/png",
      fileName: "diagram.safe-2560.png",
      path: join(outputDirectory, "diagram.safe-2560.png"),
    },
  ]);
  expect(calls[0]?.args).toContain("2560");
  expect(calls[0]?.args).toContain("--keep-aspect-ratio");
  expect(calls[0]?.args).toContain("--height");
});

test("image preview processors reject dimensions outside the supported tiers", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-invalid-tier-fixture-"));
  roots.push(root);
  const source = join(root, "photo.png");
  await writeFile(source, "png");

  await expect(
    rasterThumbnailProcessor.process({
      ...processorInput(source, "image/png", "photo.png"),
      configuration: { maximumDimension: 999 },
    }),
  ).rejects.toThrow("must be one of 640, 1280, 2560");
});

test("empty image processor configuration retains deterministic legacy output identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-legacy-image-fixture-"));
  roots.push(root);
  const rasterSource = join(root, "photo.png");
  const svgSource = join(root, "diagram.svg");
  const outputDirectory = join(root, "outputs");
  await mkdir(outputDirectory);
  await writeFile(rasterSource, "png");
  await writeFile(svgSource, "<svg/>");
  const calls: string[][] = [];
  const runSandboxedProcess = async (request: { args: string[] }) => {
    calls.push(request.args);
    return { stdout: new Uint8Array(), stderr: new Uint8Array() };
  };

  const raster = await rasterThumbnailProcessor.process({
    ...processorInput(rasterSource, "image/png", "photo.png"),
    outputDirectory,
    configuration: {
      tools: { rasterizer: "/usr/bin/magick" },
      toolDigests: { rasterizer: "a".repeat(64) },
    },
    runSandboxedProcess,
  });
  const svg = await svgSafePreviewProcessor.process({
    ...processorInput(svgSource, "image/svg+xml", "diagram.svg"),
    outputDirectory,
    configuration: {
      tools: { svgRasterizer: "/usr/bin/rsvg-convert" },
      toolDigests: { svgRasterizer: "b".repeat(64) },
    },
    runSandboxedProcess,
  });

  expect(raster[0]?.fileName).toBe("photo.thumbnail.png");
  expect(svg[0]?.fileName).toBe("diagram.safe.png");
  expect(calls[0]).toContain("640x640>");
  expect(calls[1]).toContain("1024");
});

test("complex archive processor fails closed without a packaged tool and does not inspect entries in process", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-processor-fixture-"));
  roots.push(root);
  const archive = join(root, "fixture.zip");
  await writeFile(archive, Buffer.from("504b0506".padEnd(44, "0"), "hex"));
  await expect(
    archiveInventoryProcessor.process(processorInput(archive, "application/zip", "fixture.zip")),
  ).rejects.toThrow("Required packaged processor tool is unavailable");
});

test("archive inventory rejects traversal and link entries before publishing metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-processor-fixture-"));
  roots.push(root);
  const archive = join(root, "fixture.zip");
  await writeFile(archive, Buffer.from("archive"));
  const base = processorInput(archive, "application/zip", "fixture.zip");
  const configured = {
    ...base,
    configuration: {
      tools: { archiveZipInventory: "/usr/bin/unzip" },
      toolDigests: { archiveZipInventory: "a".repeat(64) },
    },
  };

  await expect(
    archiveInventoryProcessor.process({
      ...configured,
      runSandboxedProcess: async () => ({
        stdout: new TextEncoder().encode(
          "-rw-r--r--  3.0 unx  4 tx 4 stor 26-Jul-30 00:00 ../escape.txt\n",
        ),
        stderr: new Uint8Array(),
      }),
    }),
  ).rejects.toThrow("unsafe entry path");

  await expect(
    archiveInventoryProcessor.process({
      ...configured,
      runSandboxedProcess: async () => ({
        stdout: new TextEncoder().encode("lrwxrwxrwx  3.0 unx  0 bx 0 stor 26-Jul-30 00:00 link\n"),
        stderr: new Uint8Array(),
      }),
    }),
  ).rejects.toThrow("link or special entry");
});

test("archive inventory selects tools by supported format and rejects unsupported containers", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-processor-fixture-"));
  roots.push(root);
  const archive = join(root, "fixture.tar");
  await writeFile(archive, Buffer.from("archive"));
  const calls: Array<{ executable: string; args: string[] }> = [];
  await archiveInventoryProcessor.process({
    ...processorInput(archive, "application/x-tar", "fixture.tar"),
    configuration: {
      tools: { archiveTarInventory: "/usr/bin/bsdtar" },
      toolDigests: { archiveTarInventory: "a".repeat(64) },
    },
    runSandboxedProcess: async (request) => {
      calls.push({ executable: request.executable, args: request.args });
      return {
        stdout: new TextEncoder().encode("-rw-r--r--  0 root wheel 4 Jul 30 00:00 safe.txt\n"),
        stderr: new Uint8Array(),
      };
    },
  });
  expect(calls).toEqual([{ executable: "/usr/bin/bsdtar", args: ["-tvf", archive] }]);

  await expect(
    archiveInventoryProcessor.process(
      processorInput(archive, "application/vnd.rar", "fixture.rar"),
    ),
  ).rejects.toThrow("does not support");
});

test("Office preview produces a safe PDF, first-page canvas image, and extracted text", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-office-fixture-"));
  roots.push(root);
  const source = join(root, "fixture.docx");
  const outputDirectory = join(root, "outputs");
  await mkdir(outputDirectory);
  await writeFile(source, "document");
  const base = processorInput(
    source,
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "fixture.docx",
  );
  let call = 0;
  const outputs = await officeSafePreviewProcessor.process({
    ...base,
    outputDirectory,
    configuration: {
      tools: {
        officeConverter: "/usr/bin/libreoffice",
        pdfText: "/usr/bin/pdftotext",
        pdfRenderer: "/usr/bin/pdftoppm",
      },
      toolDigests: {
        officeConverter: "a".repeat(64),
        pdfText: "b".repeat(64),
        pdfRenderer: "c".repeat(64),
      },
    },
    runSandboxedProcess: async () => {
      call += 1;
      if (call === 1) await writeFile(join(outputDirectory, "source.pdf"), "pdf");
      else if (call === 2) await writeFile(join(outputDirectory, "fixture.page-1.png"), "png");
      else await writeFile(join(outputDirectory, "fixture.extracted.txt"), "text");
      return { stdout: new Uint8Array(), stderr: new Uint8Array() };
    },
  });

  expect(outputs.map((output) => [output.role, output.mediaType])).toEqual([
    ["preview", "application/pdf"],
    ["canvas_preview", "image/png"],
    ["extracted_text", "text/plain"],
  ]);
  expect(call).toBe(3);
});

test("spreadsheet preview also produces a bounded CSV grid", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-spreadsheet-fixture-"));
  roots.push(root);
  const source = join(root, "forecast.xlsx");
  const outputDirectory = join(root, "outputs");
  await mkdir(outputDirectory);
  await writeFile(source, "spreadsheet");
  const base = processorInput(
    source,
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "forecast.xlsx",
  );
  let call = 0;
  const outputs = await officeSafePreviewProcessor.process({
    ...base,
    outputDirectory,
    configuration: {
      tools: {
        officeConverter: "/usr/bin/libreoffice",
        pdfText: "/usr/bin/pdftotext",
        pdfRenderer: "/usr/bin/pdftoppm",
      },
      toolDigests: {
        officeConverter: "a".repeat(64),
        pdfText: "b".repeat(64),
        pdfRenderer: "c".repeat(64),
      },
    },
    runSandboxedProcess: async () => {
      call += 1;
      if (call === 1) await writeFile(join(outputDirectory, "source.pdf"), "pdf");
      else if (call === 2) await writeFile(join(outputDirectory, "forecast.page-1.png"), "png");
      else if (call === 3) await writeFile(join(outputDirectory, "forecast.extracted.txt"), "text");
      else await writeFile(join(outputDirectory, "source.csv"), "a,b\n1,2\n");
      return { stdout: new Uint8Array(), stderr: new Uint8Array() };
    },
  });

  expect(outputs.map((output) => [output.role, output.mediaType])).toEqual([
    ["preview", "application/pdf"],
    ["canvas_preview", "image/png"],
    ["extracted_text", "text/plain"],
    ["table", "text/csv"],
  ]);
  expect(call).toBe(4);
});

test("audio waveform processor publishes bounded precomputed peaks", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-waveform-fixture-"));
  roots.push(root);
  const source = join(root, "voice.wav");
  const outputDirectory = join(root, "outputs");
  await mkdir(outputDirectory);
  await writeFile(source, "audio");
  const output = await mediaWaveformProcessor.process({
    ...processorInput(source, "audio/wav", "voice.wav"),
    outputDirectory,
    configuration: {
      tools: { mediaRenderer: "/usr/bin/ffmpeg" },
      toolDigests: { mediaRenderer: "a".repeat(64) },
    },
    runSandboxedProcess: async (request) => {
      const target = request.args.at(-1)!;
      const bytes = Buffer.alloc(4 * 400);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let index = 0; index < 400; index += 1) {
        view.setFloat32(index * 4, Math.sin(index / 8) * 0.75, true);
      }
      await writeFile(target, bytes);
      return { stdout: new Uint8Array(), stderr: new Uint8Array() };
    },
  });
  const value = JSON.parse(
    new TextDecoder().decode("bytes" in output[0]! ? output[0].bytes : new Uint8Array()),
  );
  expect(value).toMatchObject({ duration: 4, sampleRate: 100 });
  expect(value.peaks).toHaveLength(400);
  expect(Math.max(...value.peaks.map(Math.abs))).toBeLessThanOrEqual(1);
});

test("directory contact sheet sends only a bounded raster set to packaged ImageMagick", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-contact-sheet-fixture-"));
  roots.push(root);
  const outputDirectory = join(root, "outputs");
  await mkdir(outputDirectory);
  const manifest = join(root, "manifest.json");
  await writeFile(manifest, "{}");
  const base = processorInput(
    manifest,
    "application/vnd.agent-canvas.directory+json",
    "directory-manifest.json",
  );
  const images = await Promise.all(
    Array.from({ length: 5 }, async (_, index) => {
      const path = join(root, `image-${index}.png`);
      await writeFile(path, "png");
      return {
        id: `image-${index}`,
        sourceRevisionId: "revision-1",
        blobSha256: String(index + 1).repeat(64),
        role: "attachment" as const,
        fileName: `image-${index}.png`,
        relativePath: `icon/image-${index}.png`,
        detectedMediaType: "image/png",
        sizeBytes: 3,
        ordinal: index + 1,
        availability: "managed" as const,
        createdAt: "2026-07-29T00:00:00.000Z",
        path,
      };
    }),
  );
  const calls: Array<{ executable: string; args: string[] }> = [];
  const outputs = await directoryContactSheetProcessor.process({
    ...base,
    resources: [base.resources[0]!, ...images.map(({ path: _path, ...resource }) => resource)],
    inputPaths: new Map([
      ...base.inputPaths,
      ...images.map((image) => [image.id, image.path] as const),
    ]),
    outputDirectory,
    configuration: {
      tools: { rasterizer: "/usr/bin/magick" },
      toolDigests: { rasterizer: "a".repeat(64) },
    },
    runSandboxedProcess: async (request) => {
      calls.push({ executable: request.executable, args: request.args });
      await writeFile(request.args.at(-1)!, "contact-sheet");
      return { stdout: new Uint8Array(), stderr: new Uint8Array() };
    },
  });

  expect(outputs).toEqual([
    {
      role: "preview",
      mediaType: "image/png",
      fileName: "directory-contact-sheet.png",
      path: join(outputDirectory, "directory-contact-sheet.png"),
    },
  ]);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.executable).toBe("/usr/bin/magick");
  expect(calls[0]?.args[0]).toBe("montage");
  expect(calls[0]?.args.filter((value) => value.endsWith(".png"))).toHaveLength(5);
  expect(calls[0]?.args).not.toContain(images[4]!.path);
});

function processorInput(
  path: string,
  mediaType: string,
  fileName: string,
): DerivativeProcessorInput {
  const resource = {
    id: "resource-1",
    sourceRevisionId: "revision-1",
    blobSha256: "a".repeat(64),
    role: "primary" as const,
    fileName,
    detectedMediaType: mediaType,
    sizeBytes: 100,
    ordinal: 0,
    availability: "managed" as const,
    createdAt: "2026-07-29T00:00:00.000Z",
  };
  return {
    sourceRevisionId: "revision-1",
    resources: [resource],
    inputPaths: new Map([[resource.id, path]]),
    configuration: {},
    outputDirectory: path,
    signal: new AbortController().signal,
    limits: {
      wallClockMs: 5_000,
      maximumCpuMs: 5_000,
      maximumMemoryBytes: 512 * 1024 * 1024,
      maximumFileCount: 1_000,
      maximumPageCount: 100,
      maximumOutputCount: 8,
      maximumOutputBytes: 1_000_000,
      maximumLogBytes: 64_000,
    },
    runSandboxedProcess: async () => ({ stdout: new Uint8Array(), stderr: new Uint8Array() }),
  };
}
