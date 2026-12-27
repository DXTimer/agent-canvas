import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { CanvasContentFamily } from "./types";
import { CanvasContentPresentation } from "./CanvasContentPresentation";

function render(
  family: CanvasContentFamily,
  overrides: Partial<Parameters<typeof CanvasContentPresentation>[0]> = {},
) {
  return renderToStaticMarkup(
    <CanvasContentPresentation
      active={false}
      family={family}
      height={300}
      imageAlt="Accessible source description"
      previewMediaType=""
      previewUrl=""
      primaryMediaType=""
      primaryUrl=""
      title="Managed source"
      width={440}
      {...overrides}
    />,
  );
}

test("image presentation makes the managed visual the node surface", () => {
  const markup = render("image", {
    previewMediaType: "image/png",
    previewUrl: "/api/source-derived-resources/thumbnail/content",
  });

  expect(markup).toContain('alt="Accessible source description"');
  expect(markup).toContain('src="/api/source-derived-resources/thumbnail/content"');
  expect(markup).not.toContain("Managed Image");
});

test("image presentation selects a tier using node size and canvas zoom", () => {
  const markup = render("image", {
    imagePreviewVariants: [
      {
        dataUrl: "/api/source-derived-resources/thumbnail-640/content",
        mediaType: "image/png",
        maximumDimension: 640,
      },
      {
        dataUrl: "/api/source-derived-resources/thumbnail-1280/content",
        mediaType: "image/png",
        maximumDimension: 1280,
      },
    ],
    previewMediaType: "image/png",
    previewUrl: "/api/source-derived-resources/thumbnail-640/content",
    primaryMediaType: "image/png",
    primaryUrl: "/api/source-revision-resources/original/content",
    zoom: 2,
  });

  expect(markup).toContain('src="/api/source-derived-resources/thumbnail-1280/content"');
});

test("document and media presentations prefer safe family-specific resources", () => {
  const pdf = render("pdf", {
    previewMediaType: "image/png",
    previewUrl: "/api/source-derived-resources/page/content",
  });
  const video = render("video", {
    previewMediaType: "image/jpeg",
    previewUrl: "/api/source-derived-resources/poster/content",
  });

  expect(pdf).toContain("First rendered page of Managed source");
  expect(pdf).toContain('src="/api/source-derived-resources/page/content"');
  expect(video).toContain("Poster frame of Managed source");
  expect(video).toContain(">VIDEO<");
});

test("nonvisual families retain a bounded content surface and minimal chrome", () => {
  const text = render("text");
  const archive = render("archive");

  expect(text).toContain("Preparing preview");
  expect(text).toContain(">TEXT<");
  expect(archive).toContain("Inventory unavailable");
  expect(archive).toContain(">ARCHIVE<");
  expect(archive).toContain("data-canvas-content-presentation");
});

test("image-bearing directories render the safe contact sheet as their canvas surface", () => {
  const directory = render("directory", {
    previewMediaType: "image/png",
    previewUrl: "/api/source-derived-resources/contact-sheet/content",
    primaryMediaType: "application/vnd.agent-canvas.directory+json",
    primaryUrl: "/api/source-revision-resources/manifest/content",
  });

  expect(directory).toContain("Contact sheet for Managed source");
  expect(directory).toContain('src="/api/source-derived-resources/contact-sheet/content"');
  expect(directory).toContain(">FOLDER<");
});
