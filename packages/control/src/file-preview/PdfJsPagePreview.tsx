import { useEffect, useRef, useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";

export function PdfJsPagePreview({ fileName, url }: { fileName: string; url: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !url) return;
    let cancelled = false;
    let destroy = () => undefined;
    setState("loading");
    void import("pdfjs-dist")
      .then(async (pdfjs) => {
        pdfjs.GlobalWorkerOptions.workerSrc = new URL(
          "pdfjs-dist/build/pdf.worker.mjs",
          import.meta.url,
        ).toString();
        const task = pdfjs.getDocument({
          url,
          useWorkerFetch: true,
        });
        destroy = () => {
          void task.destroy();
        };
        const document = await task.promise;
        const page = await document.getPage(1);
        if (cancelled) return;
        const baseViewport = page.getViewport({ scale: 1 });
        const targetWidth = Math.min(960, Math.max(320, canvas.clientWidth * devicePixelRatio));
        const viewport = page.getViewport({ scale: targetWidth / baseViewport.width });
        const context = canvas.getContext("2d", { alpha: false });
        if (!context) throw new Error("Canvas rendering is unavailable.");
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        await page.render({ canvas, canvasContext: context, viewport }).promise;
        if (!cancelled) setState("ready");
      })
      .catch(() => {
        if (!cancelled) setState("error");
      });
    return () => {
      cancelled = true;
      destroy();
    };
  }, [url]);

  return (
    <VStack aria-label={`PDF.js first-page preview of ${fileName}`} gap={2}>
      {state === "loading" && (
        <HStack role="status" gap={2} vAlign="center">
          <StatusDot label="Rendering PDF" variant="neutral" isPulsing />
          <Text type="supporting" color="secondary">
            Rendering the first page…
          </Text>
        </HStack>
      )}
      {state === "error" && (
        <Banner
          status="error"
          title="PDF preview unavailable"
          description="The PDF reader could not render this document."
        />
      )}
      <canvas
        ref={canvasRef}
        className="file-preview-pdf-canvas-astryx"
        hidden={state !== "ready"}
      />
    </VStack>
  );
}
