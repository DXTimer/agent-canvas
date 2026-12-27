import { useEffect, useRef, useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import type { FilePreviewResource } from "./types";

type Waveform = { duration: number; peaks: number[] };

export function WaveSurferPreview({
  audioUrl,
  fileName,
  waveform,
}: {
  audioUrl: string;
  fileName: string;
  waveform: FilePreviewResource;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const controller = new AbortController();
    let destroy: () => void = () => undefined;
    setState("loading");
    void Promise.all([
      fetch(waveform.contentUrl, { cache: "force-cache", signal: controller.signal }).then(
        async (response) => {
          if (!response.ok) throw new Error(`Waveform request failed (${response.status}).`);
          return (await response.json()) as Waveform;
        },
      ),
      import("wavesurfer.js"),
    ])
      .then(([data, { default: WaveSurfer }]) => {
        if (
          !Number.isFinite(data.duration) ||
          data.duration <= 0 ||
          !Array.isArray(data.peaks) ||
          data.peaks.length < 2
        ) {
          throw new Error("Waveform data is malformed.");
        }
        const instance = WaveSurfer.create({
          container,
          url: audioUrl,
          peaks: [data.peaks],
          duration: data.duration,
          height: 112,
          normalize: true,
          waveColor: "#596678",
          progressColor: "#7fb8ff",
          cursorColor: "#dcecff",
          barWidth: 2,
          barGap: 2,
          barRadius: 2,
          dragToSeek: true,
        });
        destroy = () => instance.destroy();
        setState("ready");
      })
      .catch(() => {
        if (!controller.signal.aborted) setState("error");
      });
    return () => {
      controller.abort();
      destroy();
    };
  }, [audioUrl, waveform.contentUrl]);

  return (
    <VStack aria-label={`Interactive waveform of ${fileName}`} gap={2}>
      {state === "loading" && (
        <HStack role="status" gap={2} vAlign="center">
          <StatusDot label="Loading waveform" variant="neutral" isPulsing />
          <Text type="supporting" color="secondary">
            Loading waveform…
          </Text>
        </HStack>
      )}
      {state === "error" && (
        <Banner
          status="error"
          title="Waveform unavailable"
          description="The interactive audio waveform could not be loaded."
        />
      )}
      <div
        ref={containerRef}
        className="file-preview-waveform-engine-astryx"
        hidden={state === "error"}
      />
    </VStack>
  );
}
