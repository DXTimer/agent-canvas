// Opt-in real Codex + compiled daemon + production browser acceptance. No fixture events.
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  copyFile,
  chmod,
  rm,
  writeFile,
  readFile,
  realpath,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { chromium } from "playwright-core";
import { build } from "vite";
import { initializeDaemonDatabase } from "../packages/daemon/src/db/schema";
import { persistContext } from "../packages/daemon/src/contexts/store";
import { insertProviderInstance } from "../packages/daemon/src/sessions/store";
import { commandPath } from "../packages/daemon/src/system/commands";

const asyncQuestion = process.env.AGENT_CANVAS_LIVE_BROWSER_ASYNC_QUESTION === "1";
if (process.env.AGENT_CANVAS_LIVE_BROWSER_BURST !== "1" && !asyncQuestion) {
  console.log(
    "Skipped: set AGENT_CANVAS_LIVE_BROWSER_BURST=1 to use actual Codex credentials in a disposable home.",
  );
  process.exit(0);
}
const directory = await realpath(await mkdtemp(join(tmpdir(), "canvas-native-browser-burst-")));
const workspace = join(directory, "workspace"),
  home = join(directory, "codex"),
  data = join(directory, "data");
const nativeLog = join(directory, "native-tools.jsonl"),
  childPids = join(directory, "children.txt");
const daemonPort = await freePort(),
  controlPort = await freePort();
const origin = `http://127.0.0.1:${controlPort}`,
  daemonOrigin = `http://127.0.0.1:${daemonPort}`;
const hostId = `browser-burst-${randomUUID()}`,
  compiled = resolve(process.env.AGENT_CANVAS_ACCEPTANCE_DAEMON ?? "dist/agent-canvas-daemon");
const evidencePath =
  process.env.AGENT_CANVAS_BURST_EVIDENCE ??
  (asyncQuestion
    ? "/tmp/agent-canvas-browser-async-question-evidence.json"
    : "/tmp/agent-canvas-browser-burst-evidence.json");
const screenshotPath = evidencePath.replace(/\.json$/, ".png");
const evidence = {
  acceptance: asyncQuestion
    ? "actual Codex / compiled daemon / production browser same-turn async answer"
    : "actual Codex / compiled daemon / production browser burst",
  startedAt: new Date().toISOString(),
  scenarios: [],
  budgets: asyncQuestion
    ? undefined
    : {
        frameP95Ms: 50,
        inputPaintP95Ms: 75,
        scrollPaintP95Ms: 75,
        nativeToSseP95Ms: 500,
        sseToPreviewP95Ms: 250,
      },
  limitations: [],
};
let daemon, server, browser, page, sessionId;
let logs = "";
try {
  for (const path of [workspace, home, data]) await mkdir(path, { recursive: true, mode: 0o700 });
  const codex = commandPath("codex"),
    node = commandPath("node");
  assert.ok(codex && node, "Actual Codex and Node executables required");
  evidence.codexVersion = run([codex, "--version"]).trim();
  evidence.compiledSha256 = hash(await readFile(compiled));
  await copyFile(
    join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
    join(home, "auth.json"),
  );
  await chmod(join(home, "auth.json"), 0o600);
  const wrapper = join(directory, "codex-observed.cjs");
  // Transparent byte passthrough; decode only a side copy using an incremental decoder.
  await writeFile(
    wrapper,
    `#!${node}
const fs=require('node:fs'),{spawn}=require('node:child_process'),{StringDecoder}=require('node:string_decoder');
const child=spawn(${JSON.stringify(codex)},process.argv.slice(2),{env:process.env,stdio:['pipe','pipe','pipe']});
fs.appendFileSync(${JSON.stringify(childPids)},process.pid+':'+child.pid+'\\n');
process.stdin.pipe(child.stdin); child.stderr.pipe(process.stderr); let buffer=''; const decoder=new StringDecoder('utf8');
child.stdout.on('data',chunk=>{ process.stdout.write(chunk); buffer+=decoder.write(chunk); let i;
while((i=buffer.indexOf('\\n'))>=0){const line=buffer.slice(0,i);buffer=buffer.slice(i+1);try{const v=JSON.parse(line),p=v.params||{};let record;
if(v.method==='item/commandExecution/outputDelta')record={at:Date.now(),method:v.method,itemId:p.itemId,threadId:p.threadId,turnId:p.turnId,delta:p.delta};
if(v.method==='item/completed'&&p.item?.type==='commandExecution')record={at:Date.now(),method:v.method,itemId:p.item.id,threadId:p.threadId,turnId:p.turnId,final:p.item.aggregatedOutput};
if(${JSON.stringify(asyncQuestion)}&&v.method==='item/completed'&&p.item?.type==='userMessage')record={at:Date.now(),method:v.method,itemId:p.item.id,threadId:p.threadId,turnId:p.turnId,userText:(p.item.content||[]).map(part=>part.text||'').join('\\n')};
if(${JSON.stringify(asyncQuestion)}&&v.method==='item/completed'&&p.item?.delivery==='async'&&p.item.questions?.length)record={at:Date.now(),method:v.method,itemId:p.item.id,threadId:p.threadId,turnId:p.turnId,asyncQuestion:true};
if(record)fs.appendFileSync(${JSON.stringify(nativeLog)},JSON.stringify(record)+'\\n');}catch{}}});
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>child.kill(signal));
child.on('exit',code=>process.exit(code??1)); child.on('error',()=>process.exit(1));
`,
  );
  await chmod(wrapper, 0o700);
  run(["git", "init", "--initial-branch=main", workspace]);
  for (const [key, value] of [
    ["user.name", "Controlled Burst"],
    ["user.email", "burst@example.test"],
    ["commit.gpgsign", "false"],
  ])
    run(["git", "-C", workspace, "config", key, value]);
  await writeFile(join(workspace, "README.md"), "Disposable burst acceptance.\n");
  await writeFile(
    join(workspace, "burst.cjs"),
    `const fs=require('node:fs'); const sleep=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{fs.appendFileSync('runs.txt','1\\n'); for(let i=0;!fs.existsSync('start.flag');i++){if(i>900)throw Error('Acceptance browser not ready');await sleep(100);}
process.stdout.write('BURST-BEGIN\\n'); for(let i=0;i<100;i++){process.stdout.write(('batch-'+String(i).padStart(3,'0')+' repeat-me\\n').repeat(25));await sleep(40);}process.stdout.write('BURST-END\\n');})();
`,
  );
  run(["git", "-C", workspace, "add", "."]);
  run(["git", "-C", workspace, "commit", "-m", "Controlled baseline"]);
  const db = new Database(join(data, "agent-canvas.sqlite"));
  initializeDaemonDatabase(db);
  const at = new Date().toISOString();
  persistContext(db, {
    id: "burst-context",
    hostId,
    path: workspace,
    type: "repo_main",
    label: "Native burst workspace",
    repo: { root: workspace, branch: "main" },
    managedBy: "user",
    cleanupPolicy: "retain",
    createdAt: at,
    lastUsedAt: at,
  });
  insertProviderInstance(db, {
    id: "burst-codex",
    hostId,
    kind: "codex-cli",
    transport: "codex-app-server",
    enabled: true,
    label: "Native burst Codex",
    config: {
      binPath: wrapper,
      homePath: home,
      model: "gpt-6-astra",
      approvalPolicy: "never",
      sandbox: "workspace-write",
    },
    createdAt: at,
    updatedAt: at,
  });
  db.close();
  process.env.AGENT_CANVAS_DAEMON_PORT = String(daemonPort);
  const ui = join(directory, "ui");
  console.log("Building current production UI into disposable output.");
  await build({
    root: resolve("packages/control"),
    configFile: resolve("packages/control/vite.config.ts"),
    logLevel: "error",
    build: { outDir: ui, emptyOutDir: true },
  });
  daemon = Bun.spawn([compiled], {
    env: {
      ...process.env,
      AGENT_CANVAS_DATA_DIR: data,
      AGENT_CANVAS_HOST_ID: hostId,
      AGENT_CANVAS_DAEMON_PORT: String(daemonPort),
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_ALLOWED_ROOTS: workspace,
      AGENT_CANVAS_HUMAN_CONTROL_ORIGINS: `${origin},http://localhost:${controlPort}`,
      CODEX_HOME: home,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  for (const stream of [daemon.stdout, daemon.stderr])
    void (async () => {
      for await (const chunk of stream) logs = (logs + Buffer.from(chunk).toString()).slice(-16000);
    })();
  await wait(
    async () => {
      if (daemon.exitCode !== null)
        throw Error(`Compiled daemon exited ${daemon.exitCode}: ${logs.slice(-6000)}`);
      try {
        return Boolean((await json(`${daemonOrigin}/api/identity`)).host?.id);
      } catch {
        return false;
      }
    },
    45000,
    "daemon ready",
  );
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: controlPort,
    idleTimeout: 255,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/api/") || url.pathname === "/health") {
        const response = await fetch(`${daemonOrigin}${url.pathname}${url.search}`, {
          method: request.method,
          headers: request.headers,
          body: request.body,
          signal: request.signal,
        });
        const headers = new Headers(response.headers);
        headers.delete("content-encoding");
        headers.delete("content-length");
        return new Response(response.body, { status: response.status, headers });
      }
      const file = Bun.file(join(ui, url.pathname));
      return new Response((await file.exists()) ? file : Bun.file(join(ui, "index.html")));
    },
  });
  const asyncScenario = asyncQuestion
    ? await import("./acceptance/conversation-async-question-browser.mjs")
    : undefined;
  const prompt =
    asyncScenario?.prompt ??
    "Run exactly this shell command once in the current directory: node burst.cjs . The trailing period is punctuation. Do not inspect or edit the script, do not rerun it. It waits for the browser acceptance gate; allow it to complete. Then reply with exactly BURST-COMPLETE.";
  const created = await json(
    `${origin}/api/sessions`,
    post({
      hostId,
      contextId: "burst-context",
      runtimeAdapter: "codex-cli",
      providerInstanceId: "burst-codex",
      title: asyncQuestion
        ? "Native browser async answer acceptance"
        : "Native browser burst acceptance",
      mode: "real",
      prompt,
      launchOptions: { model: "gpt-6-astra", runtimeMode: "full-access" },
      initialInput: {
        text: prompt,
        model: "gpt-6-astra",
        ...(asyncQuestion ? { contexts: [asyncScenario.context] } : {}),
      },
    }),
  );
  sessionId = created.session.id;
  evidence.sessionId = sessionId;
  browser = await chromium.launch({
    executablePath:
      process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
  });
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await page.addInitScript(() => {
    const state = (window.__burst = {
      events: [],
      frames: [],
      inputPaint: [],
      scrollPaint: [],
      mutations: [],
      active: false,
    });
    const NativeEventSource = window.EventSource;
    window.EventSource = class extends NativeEventSource {
      constructor(...args) {
        super(...args);
        this.addEventListener("message", (event) => {
          try {
            const value = JSON.parse(event.data);
            if (value.kind === "runtime_event")
              state.events.push({ at: Date.now(), sequence: value.sequence, event: value.event });
          } catch {
            /* Ignore non-JSON SSE frames. */
          }
        });
      }
    };
    let previous = performance.now();
    function frame(now) {
      if (state.active) state.frames.push(now - previous);
      previous = now;
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
    document.addEventListener(
      "input",
      () => {
        if (!state.active) return;
        const at = performance.now();
        requestAnimationFrame(() => state.inputPaint.push(performance.now() - at));
      },
      true,
    );
    document.addEventListener(
      "scroll",
      () => {
        if (!state.active) return;
        const at = performance.now();
        requestAnimationFrame(() => state.scrollPaint.push(performance.now() - at));
      },
      true,
    );
    document.addEventListener("DOMContentLoaded", () =>
      new MutationObserver(() => {
        if (!state.active) return;
        const root = document.querySelector(".session-rich-view-astryx");
        if (root)
          state.mutations.push({
            at: Date.now(),
            text: [...root.querySelectorAll("pre code")]
              .map((code) =>
                [...code.querySelectorAll("[data-line]")]
                  .map((line) => (line.textContent ?? "").replaceAll("\u200b", ""))
                  .join("\n"),
              )
              .join("\n"),
          });
      }).observe(document.body, { childList: true, characterData: true, subtree: true }),
    );
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${origin}/?view=sessions&sessionId=${sessionId}`, {
    waitUntil: "domcontentloaded",
  });
  if (asyncScenario) {
    await asyncScenario.verify({
      page,
      origin,
      sessionId,
      evidence,
      screenshotPath,
      json,
      wait,
      nativeRecords,
    });
    evidence.pageErrors = errors;
    assert.deepEqual(errors, []);
  } else {
    const editor = page.getByRole("textbox", { name: "Session follow-up", exact: true });
    await editor.waitFor({ state: "visible", timeout: 45000 });
    await wait(
      async () => {
        try {
          return (await readFile(join(workspace, "runs.txt"), "utf8")).length > 0;
        } catch {
          return false;
        }
      },
      60000,
      "native command started",
    );
    console.log("Actual command is waiting; browser composer ready.");
    // Expand the actual tool/activity row before releasing native output.
    const activity = page.locator(".session-tool-activity-astryx");
    await activity.waitFor({ state: "visible", timeout: 15000 });
    console.log(
      "Activity controls:",
      await activity.locator("button,[role=button]").allTextContents(),
    );
    await activity.locator("button,[role=button]").first().click();
    await editor.fill("Responsive draft: ");
    await editor.press("End");
    await page.evaluate(() => {
      window.__burst.active = true;
    });
    const burstStart = Date.now();
    await writeFile(join(workspace, "start.flag"), "go");
    const typing = (async () => {
      for (let i = 0; i < 100; i++) {
        await editor.press("x");
        await Bun.sleep(25);
      }
    })();
    const scrolling = (async () => {
      for (let i = 0; i < 24; i++) {
        await page.locator(".session-rich-view-astryx").evaluate((el, i) => {
          el.scrollTop = i % 2 ? el.scrollHeight : 0;
        }, i);
        await Bun.sleep(120);
      }
    })();
    await Promise.all([typing, scrolling]);
    await wait(
      async () => {
        const records = await nativeRecords();
        return records.some((r) => typeof r.final === "string" && r.final.includes("BURST-END"));
      },
      60000,
      "native final output",
    );
    await wait(
      async () => {
        const history = await json(
          `${origin}/api/sessions/${sessionId}/conversation/history?limit=200`,
        );
        return history.events.some(
          (x) => x.event.type === "message_chunk" && x.event.text?.includes("BURST-COMPLETE"),
        );
      },
      60000,
      "durable turn complete",
    );
    await page
      .getByText("BURST-COMPLETE", { exact: true })
      .first()
      .waitFor({ state: "visible", timeout: 15000 });
    const burstEnd = Date.now();
    await page.evaluate(() => {
      window.__burst.active = false;
    });
    assert.equal(
      await editor.innerText(),
      "Responsive draft: " + "x".repeat(100),
      "Typing is retained exactly during native output",
    );
    const records = await nativeRecords();
    const final = records.find((r) => r.final?.includes("BURST-END"));
    assert.ok(final);
    const nativeDeltas = records.filter(
      (r) => r.itemId === final.itemId && typeof r.delta === "string",
    );
    const nativeText = nativeDeltas.map((r) => r.delta).join("");
    const browserState = await page.evaluate(() => window.__burst);
    const unique = [...new Map(browserState.events.map((r) => [r.sequence, r])).values()];
    const toolEvents = unique.filter(
      (r) => r.event.type === "tool_call" && r.event.toolCallId === final.itemId,
    );
    // The daemon bounds tool frames to 2 KiB. A final native snapshot becomes one
    // snapshot frame followed by delta continuations; reconstruct those semantics.
    const snapshotIndex = toolEvents.findIndex(
      (r) =>
        r.event.outputMode === "snapshot" &&
        typeof r.event.output === "string" &&
        r.event.output.length > 0,
    );
    evidence.transportFrames = toolEvents.map(({ sequence, event }) => ({
      sequence,
      eventId: event.eventId,
      outputMode: event.outputMode,
      status: event.status,
      bytes: typeof event.output === "string" ? Buffer.byteLength(event.output) : 0,
    }));
    assert.ok(snapshotIndex >= 0, "Native completion snapshot reached browser SSE");
    const liveDeltas = toolEvents
      .slice(0, snapshotIndex)
      .filter((r) => r.event.outputMode === "delta");
    const deliveredDelta = liveDeltas.map((r) => r.event.output ?? "").join("");
    let browserFinal = "";
    for (const { event } of toolEvents) {
      if (typeof event.output !== "string") continue;
      browserFinal = event.outputMode === "snapshot" ? event.output : browserFinal + event.output;
    }
    const deliveredFinal = toolEvents.at(-1);
    assert.equal(
      hash(deliveredDelta),
      hash(nativeText),
      "Browser SSE preserves exact native-delivered delta bytes",
    );
    assert.equal(
      hash(browserFinal),
      hash(final.final),
      "Browser SSE reconstructs chunked native final snapshot",
    );
    const history = await json(
      `${origin}/api/sessions/${sessionId}/conversation/history?limit=200`,
    );
    const durable = history.events.find(
      (r) => r.event.type === "tool_call" && r.event.toolCallId === final.itemId,
    );
    assert.equal(
      hash(durable?.event.output ?? ""),
      hash(final.final),
      "Durable history preserves native final snapshot",
    );
    for (const e of [deliveredFinal.event, durable.event]) {
      assert.equal(e.threadId, final.threadId);
      assert.equal(e.turnId, final.turnId);
      assert.equal(e.itemId, final.itemId);
    }
    assert.equal(
      (await readFile(join(workspace, "runs.txt"), "utf8")).trim(),
      "1",
      "Exactly one actual burst command",
    );
    const expected =
      "BURST-BEGIN\n" +
      Array.from({ length: 100 }, (_, i) =>
        ("batch-" + String(i).padStart(3, "0") + " repeat-me\n").repeat(25),
      ).join("") +
      "BURST-END\n";
    let nativeCumulative = 0;
    const nativeToSse = nativeDeltas.map((record) => {
      nativeCumulative += Buffer.byteLength(record.delta);
      let delivered = 0;
      const arrival = liveDeltas.find((entry) => {
        delivered += Buffer.byteLength(entry.event.output ?? "");
        return delivered >= nativeCumulative;
      });
      assert.ok(arrival, "Every native delta reached browser");
      return arrival.at - record.at;
    });
    const sseToPreview = [];
    let previewPrefix = "";
    for (const entry of liveDeltas) {
      previewPrefix += entry.event.output ?? "";
      if (previewPrefix.length > 4000) break;
      const mutation = browserState.mutations.find(
        (m) => m.at >= entry.at && m.text.includes(previewPrefix),
      );
      assert.ok(mutation, "First bounded preview bytes render during streaming");
      sseToPreview.push(mutation.at - entry.at);
    }
    evidence.bytes = {
      script: Buffer.byteLength(expected),
      nativeDelta: Buffer.byteLength(nativeText),
      nativeFinal: Buffer.byteLength(final.final),
      browserDelta: Buffer.byteLength(deliveredDelta),
      browserFinal: Buffer.byteLength(browserFinal),
      durableFinal: Buffer.byteLength(durable.event.output),
      nativeMissingComparedWithScript: Buffer.byteLength(expected) - Buffer.byteLength(final.final),
    };
    evidence.identity = {
      threadId: final.threadId,
      turnId: final.turnId,
      itemId: final.itemId,
      nativeDeltaFrames: nativeDeltas.length,
      browserTransportFrames: toolEvents.length,
    };
    evidence.hashes = {
      nativeFinal: hash(final.final),
      browserFinal: hash(browserFinal),
      durableFinal: hash(durable.event.output),
    };
    evidence.metrics = {
      elapsedMs: burstEnd - burstStart,
      frames: stats(browserState.frames),
      inputPaint: stats(browserState.inputPaint),
      scrollPaint: stats(browserState.scrollPaint),
      nativeToSse: stats(nativeToSse),
      sseToPreview: stats(sseToPreview),
    };
    evidence.pageErrors = errors;
    // Payload is intentionally bounded at 4,000 characters; full bytes remain in SSE/history.
    const preview = final.final.slice(0, 4000) + (final.final.length > 4000 ? "…" : "");
    const body = await page
      .locator(".session-rich-view-astryx pre code")
      .evaluateAll((codes) =>
        codes
          .map((code) =>
            [...code.querySelectorAll("[data-line]")]
              .map((line) => (line.textContent ?? "").replaceAll("\u200b", ""))
              .join("\n"),
          )
          .join("\n"),
      );
    evidence.preview = { rendered: body.includes(preview), limit: 4000 };
    if (!evidence.preview.rendered) {
      console.log("Tool preview not yet expanded; checking actual tool buttons.");
      console.log(
        (await page.getByRole("button").allTextContents())
          .filter((x) => /tool|exec|burst|command/i.test(x))
          .slice(0, 20),
      );
    }
    await page.screenshot({ path: screenshotPath, fullPage: true });
    assert.ok(evidence.preview.rendered, "Actual DOM contains exact bounded native tool preview");
    assert.ok(browserState.inputPaint.length >= 90);
    assert.ok(browserState.scrollPaint.length >= 8);
    for (const [metric, budget] of [
      ["frames", "frameP95Ms"],
      ["inputPaint", "inputPaintP95Ms"],
      ["scrollPaint", "scrollPaintP95Ms"],
      ["nativeToSse", "nativeToSseP95Ms"],
      ["sseToPreview", "sseToPreviewP95Ms"],
    ])
      assert.ok(
        evidence.metrics[metric].p95 <= evidence.budgets[budget],
        `${metric} p95 ${evidence.metrics[metric].p95}ms exceeded ${evidence.budgets[budget]}ms`,
      );
    assert.deepEqual(errors, []);
    evidence.scenarios.push(
      "Actual native byte passthrough observed independently",
      "Compiled daemon SSE exact deltas and snapshot",
      "Durable history exact final bytes and native identities",
      "Production browser exact bounded output preview",
      "100 keystrokes retained during output",
      "Scroll and input paint responsiveness during output",
    );
    evidence.limitations.push(
      "One local session and command; performance measured at the wide viewport, with subsequent wide/narrow layout checks. Not a whole-fleet load test. Tool DOM intentionally previews 4,000 characters. Native pre-transport loss is reported separately.",
    );
    evidence.responsiveLayout = [];
    for (const theme of ["light", "dark"])
      for (const width of [1440, 390]) {
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width, height: 1000 });
        // Resizing alone must produce usable input without changing the saved
        // desktop sidebar preference or remounting the editor.
        const list = page.getByRole("complementary", { name: "Session sidepanel" });
        if (width < 768) await list.waitFor({ state: "detached" });
        else await list.waitFor({ state: "visible" });
        await page.evaluate(
          () =>
            new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        );
        const columns = await page.locator(".coding-conversation-column").evaluateAll((elements) =>
          elements.map((element) => {
            const box = element.getBoundingClientRect(),
              parent = element.parentElement.getBoundingClientRect();
            return {
              width: box.width,
              available: parent.width,
              centerOffset: Math.abs((box.left + box.right - parent.left - parent.right) / 2),
            };
          }),
        );
        assert.equal(columns.length, 2);
        for (const column of columns) {
          assert.ok(column.width <= 768.5 && column.width > 0);
          if (width < 768)
            assert.ok(column.width >= 300, "Automatic narrow layout leaves usable input width");
          assert.ok(column.centerOffset < 1);
        }
        assert.ok(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          "The full application shell has no horizontal overflow",
        );
        assert.equal(
          await editor.innerText(),
          "Responsive draft: " + "x".repeat(100),
          "Responsive layout preserves the draft",
        );
        const path = `/tmp/agent-canvas-native-width-${theme}-${width}.png`;
        await page.screenshot({ path, fullPage: true });
        evidence.responsiveLayout.push({ theme, viewport: width, columns, screenshot: path });
      }
    evidence.scenarios.push(
      "Full app wide 768px columns and automatic narrow sidebar collapse in light/dark; draft and desktop preference preserved",
    );
    console.log(
      JSON.stringify({
        bytes: evidence.bytes,
        metrics: evidence.metrics,
        preview: evidence.preview,
        responsiveLayout: evidence.responsiveLayout,
      }),
    );
  }
} catch (error) {
  evidence.error = error instanceof Error ? error.message : String(error);
  evidence.daemonExitCode = daemon?.exitCode;
  evidence.startupDiagnostics = logs.slice(-12000);
  if (page) {
    await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
    evidence.pageText = (
      await page
        .locator("body")
        .innerText()
        .catch(() => "")
    ).slice(-16000);
  }
  throw error;
} finally {
  evidence.finishedAt = new Date().toISOString();
  await writeFile(evidencePath, JSON.stringify(evidence, null, 2));
  console.log("Cleaning owned browser and daemon.");
  await Promise.race([browser?.close(), Bun.sleep(5000)]);
  void server?.stop(true);
  if (daemon && daemon.exitCode === null) {
    daemon.kill("SIGTERM");
    await Promise.race([daemon.exited, Bun.sleep(3000)]);
    if (daemon.exitCode === null) {
      daemon.kill("SIGKILL");
      await daemon.exited;
    }
  }
  // Only children created by this private observational wrapper are eligible for cleanup.
  for (const pair of (await readFile(childPids, "utf8").catch(() => "")).trim().split("\n"))
    for (const id of pair.split(":")) {
      const pid = Number(id);
      if (pid > 1)
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          /* Owned child already exited. */
        }
    }
  await rm(directory, { recursive: true, force: true });
  console.log(`Evidence: ${evidencePath}`);
}
function run(args) {
  const result = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode) throw Error(result.stderr.toString());
  return result.stdout.toString();
}
function post(body) {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}
async function json(url, init) {
  const r = await fetch(url, init);
  const b = await r.json();
  if (!r.ok) throw Error(`${new URL(url).pathname}: ${r.status} ${JSON.stringify(b)}`);
  return b;
}
async function wait(fn, timeout, label) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await fn()) return;
    await Bun.sleep(150);
  }
  throw Error(`Timed out: ${label}`);
}
async function freePort() {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = s.port;
  await s.stop(true);
  assert.ok(![4127, 43187, 5173, 5417, 5418, 5733].includes(port));
  return port;
}
async function nativeRecords() {
  return (await readFile(nativeLog, "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}
function stats(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: sorted[Math.floor(sorted.length * 0.5)] ?? null,
    p95: sorted[Math.floor(sorted.length * 0.95)] ?? null,
    max: sorted.at(-1) ?? null,
  };
}
