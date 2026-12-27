import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { prepareDesktopDevBundle } from "./desktop-macos-bundle.mjs";
const root = resolve(import.meta.dirname, "..");
if (process.platform !== "darwin") throw new Error("Native terminal acceptance requires macOS.");
const revision = readFileSync(
  join(root, "packages/control/src/components/terminal/ghostty/vendor/VERSION"),
  "utf8",
).trim();
const source =
  process.env.GHOSTTY_SOURCE_DIR ||
  join(process.env.HOME, ".cache/agent-canvas", `ghostty-native-${revision.slice(0, 8)}`);
const kit = process.env.AGENT_CANVAS_GHOSTTY_KIT || join(source, "macos/GhosttyKit.xcframework");
if (readFileSync(join(kit, "agent-canvas-revision"), "utf8").trim() !== revision)
  throw new Error("GhosttyKit revision mismatch.");
const slice = join(kit, process.arch === "arm64" ? "macos-arm64" : "macos-x86_64");
const rmux = Bun.which("rmux");
if (!rmux) throw new Error("Real rmux is required.");
const python = Bun.which("python3");
if (!python) throw new Error("Python 3 is required for the raw PTY workload.");
const inputOnly = process.argv.includes("--input-only");
const viewportOnly = process.argv.includes("--viewport-only");
const directory = mkdtempSync(join(tmpdir(), "agent-canvas-native-acceptance-"));
const prefix = `agent-canvas-native-acceptance-${process.pid}-${Date.now()}`;
const endpoints = Array.from(
  { length: inputOnly || viewportOnly ? 1 : 8 },
  (_, i) => `${prefix}-${i}`,
);
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
try {
  const executable = join(directory, "native-acceptance");
  await run([
    "clang",
    "-O2",
    "-fobjc-arc",
    "-fblocks",
    "-I",
    join(slice, "Headers"),
    join(root, "packages/desktop/src-tauri/native/ghostty_acceptance.m"),
    join(slice, "libghostty-internal-fat.a"),
    "-lc++",
    ...[
      "AppKit",
      "Foundation",
      "WebKit",
      "Metal",
      "QuartzCore",
      "CoreText",
      "CoreGraphics",
      "Carbon",
      "IOSurface",
    ].flatMap((name) => ["-framework", name]),
    "-o",
    executable,
  ]);
  const workload = join(directory, "workload.py");
  writeFileSync(
    workload,
    "import sys,time,pathlib,os\nprint('NATIVE_WORKLOAD_'+sys.argv[1],flush=True)\ntrigger=pathlib.Path(sys.argv[2])/sys.argv[1]\nwhile not trigger.exists(): time.sleep(.01)\nframe=b'\\x1b[H'+(b'frame data '+b'x'*110+b'\\r\\n')*70\nframe=frame[:8192]\nfor i in range(300):\n os.write(1,frame);time.sleep(1/60)\nprint('\\r\\nNATIVE_STREAM_DONE',flush=True)\nwhile True: time.sleep(1)\n",
  );
  writeFileSync(
    join(directory, "input.py"),
    "import sys,os,tty\ntty.setraw(0)\nwith open(sys.argv[1],'wb',buffering=0) as log:\n os.write(1,b'\\x1b[>11u\\x1b[?2004hINPUT_READY\\r\\n')\n while True:\n  data=os.read(0,4096)\n  if not data: break\n  log.write(data)\n",
  );
  for (let i = 0; i < endpoints.length; i++)
    await run([
      rmux,
      "-L",
      endpoints[i],
      "new-session",
      "-d",
      "-s",
      endpoints[i],
      `${quote(python)} -u ${quote(workload)} ${i} ${quote(directory)}`,
    ]);
  const command = [
    prepareDesktopDevBundle(executable, {
      identifier: "com.simplyq.agentcanvas.native-acceptance",
      productName: "Agent Canvas Native Acceptance",
    }),
    rmux,
    prefix,
    resolve(kit, "../../zig-out/share/ghostty"),
    directory,
    python,
    viewportOnly ? "viewport-only" : inputOnly ? "input-only" : "full",
  ];
  const result = viewportOnly
    ? await (
        await import("./verify-native-terminal-viewport.mjs")
      ).verifyNativeViewport(command, directory, rmux, endpoints[0])
    : JSON.parse(await output(command));
  const remainingClients = [];
  if (!viewportOnly)
    for (const endpoint of endpoints)
      remainingClients.push((await output([rmux, "-L", endpoint, "list-clients"])).trim());
  if (remainingClients.some(Boolean))
    throw new Error("Native viewer remained attached after route cleanup.");
  const evidence = {
    ...result,
    remainingViewers: 0,
    ghosttyRevision: revision,
    architecture: process.arch,
    transport: viewportOnly
      ? "native AppKit GhosttyKit, real rmux and daemon WebSocket arbiter"
      : inputOnly
        ? "native AppKit GhosttyKit and raw PTY; controlled IME callbacks"
        : "real rmux, native AppKit GhosttyKit and Metal; isolated shell workload and input checks",
    date: new Date().toISOString(),
  };
  const destination = process.argv.slice(2).find((argument) => !argument.startsWith("--"));
  if (destination) writeFileSync(resolve(destination), JSON.stringify(evidence, null, 2) + "\n");
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  for (const endpoint of endpoints) await run([rmux, "-L", endpoint, "kill-server"], true);
  rmSync(directory, { recursive: true, force: true });
}
async function run(command, allowFailure = false) {
  const child = Bun.spawn(command, {
    cwd: root,
    stdout: allowFailure ? "ignore" : "inherit",
    stderr: allowFailure ? "ignore" : "inherit",
  });
  const exit = await child.exited;
  if (exit && !allowFailure) throw new Error(`${command[0]} exited ${exit}`);
}
async function output(command) {
  const child = Bun.spawn(command, { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [text, errors, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exit) throw new Error(`${command[0]} exited ${exit}: ${errors}`);
  return text;
}
