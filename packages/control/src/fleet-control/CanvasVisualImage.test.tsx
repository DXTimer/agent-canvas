import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CanvasVisualImage } from "./CanvasVisualImage";

test("visual image presentation keeps the media dominant and chrome selection-scoped", () => {
  const markup = renderToStaticMarkup(
    <CanvasVisualImage
      active={false}
      alt="A reference composition"
      height={320}
      src="/api/source-revision-resources/resource-1/content"
      title="composition.png"
      width={480}
    />,
  );

  expect(markup).toContain('data-testid="canvas-visual-image"');
  expect(markup).toContain("object-fit:contain");
  expect(markup).toContain('alt="A reference composition"');
  expect(markup).toContain("composition.png");
  expect(markup).toContain("opacity:0");
  expect(markup).not.toContain("Managed image");
});

test("visual image presentation exposes editing only in its active chrome", () => {
  const inactive = renderToStaticMarkup(
    <CanvasVisualImage
      active={false}
      alt="Reference"
      height={320}
      onEdit={() => undefined}
      src="/source.png"
      title="source.png"
      width={480}
    />,
  );
  const active = renderToStaticMarkup(
    <CanvasVisualImage
      active
      alt="Reference"
      height={320}
      onEdit={() => undefined}
      src="/source.png"
      title="source.png"
      width={480}
    />,
  );

  expect(inactive).not.toContain('data-testid="canvas-visual-image-edit"');
  expect(active).toContain('data-testid="canvas-visual-image-edit"');
  expect(active).toContain('aria-label="Edit source.png"');
});
