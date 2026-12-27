import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "@astryxdesign/theme-neutral/theme.css";
import "../../styles.css";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { Component, useState, type ReactNode } from "react";
import { DesktopActivity } from "../../DesktopActivity";
import { holdDesktopActivity } from "../../desktop-activity";
import { createRoot } from "react-dom/client";
import { Button } from "@astryxdesign/core/Button";
import { HStack, VStack, StackItem } from "@astryxdesign/core/Stack";
import { SessionTerminalPane } from "./SessionTerminalPane";
import { GhosttyTerminalCore, type GhosttySnapshot } from "./ghostty/core";
import { GhosttyTerminalSurface } from "./ghostty/surface";
import { resetTerminalPaneCache } from "./terminalPaneCache";

// Observe real engine snapshots and real socket traffic without replacing either.
const evidence = {
  snapshots: [] as GhosttySnapshot[],
  synchronizedSnapshots: 0,
  geometry: { width: 0, height: 0, originY: 0 },
  measurePerformance: false,
  timings: [] as { kind: string; at: number; duration: number; text?: string }[],
  inputs: [] as string[],
  sockets: [] as WebSocket[],
  listFocus: 0,
  mounts: 0,
  cleanups: 0,
};
// A class lifecycle, like FleetControl's connection owner, must reconnect on reveal.
class LifecycleProbe extends Component<{ children: ReactNode }> {
  componentDidMount() {
    evidence.mounts += 1;
  }
  componentWillUnmount() {
    evidence.cleanups += 1;
  }
  render() {
    return this.props.children;
  }
}
const snapshot = GhosttyTerminalCore.prototype.snapshot;
GhosttyTerminalCore.prototype.snapshot = function () {
  if (this.isSynchronizedOutput()) evidence.synchronizedSnapshots += 1;
  const value = snapshot.call(this);
  evidence.snapshots.push(value);
  return value;
};
const fit = GhosttyTerminalSurface.prototype.fit;
let observedSurface: GhosttyTerminalSurface | undefined;
const surfaceWrite = GhosttyTerminalSurface.prototype.write;
GhosttyTerminalSurface.prototype.write = function (data) {
  observedSurface = this;
  surfaceWrite.call(this, data);
};
GhosttyTerminalSurface.prototype.fit = function () {
  if (!evidence.measurePerformance) return fit.call(this);
  const at = performance.now();
  const result = fit.call(this);
  evidence.timings.push({ kind: "fit", at, duration: performance.now() - at });
  return result;
};
window.addEventListener(
  "keydown",
  () => {
    if (evidence.measurePerformance)
      evidence.timings.push({ kind: "key", at: performance.now(), duration: 0 });
  },
  { capture: true },
);
const coreWrite = GhosttyTerminalCore.prototype.write;
GhosttyTerminalCore.prototype.write = function (data) {
  if (!evidence.measurePerformance) return coreWrite.call(this, data);
  const at = performance.now();
  coreWrite.call(this, data);
  evidence.timings.push({ kind: "write", at, duration: performance.now() - at });
};
const endSynchronizedOutput = GhosttyTerminalCore.prototype.endSynchronizedOutput;
GhosttyTerminalCore.prototype.endSynchronizedOutput = function () {
  if (evidence.measurePerformance)
    evidence.timings.push({ kind: "timeout", at: performance.now(), duration: 0 });
  endSynchronizedOutput.call(this);
};
const surfacePrototype = GhosttyTerminalSurface.prototype as unknown as {
  renderFrame(): void;
  metrics: { width: number; height: number };
  originY: number;
};
const renderFrame = surfacePrototype.renderFrame;
surfacePrototype.renderFrame = function () {
  const count = evidence.snapshots.length;
  const at = evidence.measurePerformance ? performance.now() : 0;
  renderFrame.call(this);
  evidence.geometry = { ...this.metrics, originY: this.originY };
  if (evidence.measurePerformance && evidence.snapshots.length !== count)
    evidence.timings.push({
      kind: "paint",
      at,
      duration: performance.now() - at,
      text: evidence.snapshots
        .at(-1)!
        .rowData.map((row) => row.text)
        .join("\n"),
    });
};
window.addEventListener(
  "wheel",
  () => {
    if (evidence.measurePerformance)
      evidence.timings.push({ kind: "wheel", at: performance.now(), duration: 0 });
  },
  { capture: true },
);
const NativeSocket = window.WebSocket;
window.WebSocket = class extends NativeSocket {
  constructor(url: string | URL, protocols?: string | string[]) {
    super(url, protocols);
    evidence.sockets.push(this);
  }
  override send(data: string | Blob | BufferSource) {
    if (ArrayBuffer.isView(data)) {
      const text = new TextDecoder().decode(data);
      evidence.inputs.push(text);
      if (evidence.measurePerformance)
        evidence.timings.push({ kind: "input", at: performance.now(), duration: 0, text });
    }
    super.send(data);
  }
};

const params = new URLSearchParams(location.search);
const first = params.get("session")!;
const second = `${first}-second`;
function Fixture() {
  const [session, setSession] = useState(first);
  const [mode, setMode] = useState<"dark" | "light">("dark");
  const [shown, setShown] = useState(true);
  const [live, setLive] = useState(true);
  return (
    <Theme theme={neutralTheme} mode={mode}>
      <VStack height="100vh" gap={0}>
        <HStack gap={1} padding={1}>
          <Button
            label="First session"
            onClick={() => {
              setSession(first);
              setLive(true);
            }}
          />
          <Button
            label="Second session"
            onClick={() => {
              setSession(second);
              setLive(true);
            }}
          />
          <Button label="Theme" onClick={() => setMode(mode === "dark" ? "light" : "dark")} />
          <Button label="Visibility" onClick={() => setShown(!shown)} />
          <Button
            label="Replay"
            onClick={() => {
              setLive(false);
              setSession(`${first}-log`);
            }}
          />
        </HStack>
        <StackItem size="fill" style={{ display: shown ? undefined : "none" }}>
          <SessionTerminalPane
            key={session}
            sessionId={session}
            live={live}
            autoFocus
            onRequestSessionListFocus={() => {
              evidence.listFocus += 1;
            }}
          />
        </StackItem>
      </VStack>
    </Theme>
  );
}
const root = createRoot(document.getElementById("root")!);
root.render(
  <DesktopActivity>
    <LifecycleProbe>
      <Fixture />
    </LifecycleProbe>
  </DesktopActivity>,
);
let releaseActivity: (() => void) | undefined;
Object.assign(window, {
  terminalEvidence: evidence,
  writeTerminalBurst(data: string) {
    if (!observedSurface) throw new Error("The real terminal surface has not received output");
    observedSurface.write(data);
  },
  holdTerminalActivity(hold: boolean) {
    releaseActivity?.();
    releaseActivity = hold ? holdDesktopActivity() : undefined;
  },
  disposeTerminalFixture() {
    root.unmount();
    resetTerminalPaneCache();
  },
});
