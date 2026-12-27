import { GhosttyTerminalSurface } from "../components/terminal/ghostty/surface";
import { ghosttyTheme } from "../components/terminal/ghostty/appearance";
import { BASE_TERMINAL_FONT_SIZE } from "../components/terminal/terminalAppearance";

/** Dev-only real-capture replay: /headroom.html?session=<id>&seconds=20.
 * Measure Chrome main-thread traces and long animation frames at both rates.
 * These measurements characterize Ghostty; they do not establish a speedup
 * against the previous renderer. This page is excluded from production builds.
 */
type Rate = { name: string; bytesPerSecond: number };

const CHUNK_BYTES = 2048;
const RATES: Rate[] = [
  { name: "stream-250KBps", bytesPerSecond: 250_000 },
  { name: "burst-2MBps", bytesPerSecond: 2_000_000 },
];

type LoafSample = { blockingDuration: number; styleAndLayoutMs: number; duration: number };

function observeLongAnimationFrames(sink: LoafSample[]) {
  // LoAF only reports frames >= 50ms. At real density expect ZERO entries from
  // either renderer — absence proves nothing, but any entry is a real jank find.
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as PerformanceEntry[]) {
        const e = entry as PerformanceEntry & {
          blockingDuration?: number;
          styleAndLayoutStart?: number;
        };
        const end = e.startTime + e.duration;
        sink.push({
          blockingDuration: e.blockingDuration ?? 0,
          styleAndLayoutMs: e.styleAndLayoutStart ? end - e.styleAndLayoutStart : 0,
          duration: e.duration,
        });
      }
    });
    observer.observe({ type: "long-animation-frame", buffered: true } as PerformanceObserverInit);
    return () => observer.disconnect();
  } catch {
    return () => {};
  }
}

async function loadCapture(sessionId: string): Promise<Uint8Array> {
  const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/terminal-log`);
  if (!response.ok) throw new Error(`terminal-log ${response.status} for ${sessionId}`);
  return new TextEncoder().encode(await response.text());
}

export async function runHeadroom() {
  const params = new URLSearchParams(window.location.search);
  const renderer = "ghostty";
  const sessionId = params.get("session");
  if (!sessionId) throw new Error("Pass ?session=<id> to replay a terminal log");
  const seconds = Number(params.get("seconds") ?? 20);

  const capture = await loadCapture(sessionId);
  const host = document.getElementById("host") as HTMLDivElement;
  host.style.position = "relative";
  const terminal = await GhosttyTerminalSurface.create(host, {
    theme: ghosttyTheme("dark"),
    font: { size: BASE_TERMINAL_FONT_SIZE },
    onData: () => {},
    onResize: () => {},
    onSelectionChange: () => {},
    beforeKey: () => false,
    onLinkActivate: () => {},
  });
  const results: Record<string, unknown>[] = [];
  for (const rate of RATES) {
    const loaf: LoafSample[] = [];
    const stopObserving = observeLongAnimationFrames(loaf);
    const chunksPerSecond = rate.bytesPerSecond / CHUNK_BYTES;
    const intervalMs = Math.max(4, Math.round(1000 / chunksPerSecond));
    const chunksPerTick = Math.max(1, Math.round(chunksPerSecond / (1000 / intervalMs)));

    let offset = 0;
    let written = 0;
    const startedAt = performance.now();
    await new Promise<void>((resolve) => {
      const timer = window.setInterval(() => {
        for (let i = 0; i < chunksPerTick; i += 1) {
          if (offset >= capture.length) offset = 0; // loop the capture
          const end = Math.min(capture.length, offset + CHUNK_BYTES);
          terminal.write(capture.subarray(offset, end));
          written += end - offset;
          offset = end;
        }
        if (performance.now() - startedAt >= seconds * 1000) {
          window.clearInterval(timer);
          resolve();
        }
      }, intervalMs);
    });
    stopObserving();

    const elapsedMs = performance.now() - startedAt;
    results.push({
      rate: rate.name,
      elapsedMs: Math.round(elapsedMs),
      bytesWritten: written,
      effectiveBytesPerSecond: Math.round(written / (elapsedMs / 1000)),
      longAnimationFrames: {
        count: loaf.length,
        totalBlockingMs: Math.round(loaf.reduce((sum, s) => sum + s.blockingDuration, 0)),
        totalStyleAndLayoutMs: Math.round(loaf.reduce((sum, s) => sum + s.styleAndLayoutMs, 0)),
      },
    });
  }

  const paneSpans = host.querySelectorAll("span").length;
  const paneCanvases = host.querySelectorAll("canvas").length;
  terminal.dispose();

  const summary = {
    renderer,
    sessionId,
    rendererConfirmed: paneCanvases === 1 && paneSpans === 0,
    paneSpans,
    paneCanvases,
    results,
  };
  (window as unknown as { __headroom: unknown }).__headroom = summary;
  console.log("HEADROOM_RESULT " + JSON.stringify(summary));
  return summary;
}
