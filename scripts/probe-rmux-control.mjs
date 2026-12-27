#!/usr/bin/env node

import { execFileSync, spawn } from "node:child_process";

const socketName = `agent-canvas-rmux-probe-${process.pid}-${Date.now()}`;
const sessionName = "agent-canvas-probe";
const rmuxArgs = ["-L", socketName];

function runRmux(args, options = {}) {
  return execFileSync("rmux", [...rmuxArgs, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
}

function cleanup() {
  try {
    runRmux(["kill-server"], { stdio: "ignore" });
  } catch {
    // The probe socket may already be gone.
  }
}

function decodeTmuxOctalPayload(payload) {
  const bytes = [];
  for (let index = 0; index < payload.length; index += 1) {
    const char = payload[index];
    if (char === "\\" && /^[0-7]{3}$/.test(payload.slice(index + 1, index + 4))) {
      bytes.push(Number.parseInt(payload.slice(index + 1, index + 4), 8));
      index += 3;
      continue;
    }
    bytes.push(char.charCodeAt(0));
  }
  return Buffer.from(bytes);
}

async function main() {
  cleanup();
  const version = runRmux(["-V"]).trim();
  const capabilities = JSON.parse(runRmux(["capabilities", "--json"]));
  if (!capabilities.capabilities?.includes("stream.attach")) {
    throw new Error("rmux does not report stream.attach support");
  }
  if (!capabilities.capabilities?.includes("stream.attach.resize_geometry")) {
    throw new Error("rmux does not report resize support");
  }

  runRmux([
    "new-session",
    "-d",
    "-s",
    sessionName,
    "-x",
    "80",
    "-y",
    "24",
    String.raw`printf '\033[38;2;12;200;120mRMUX_TRUECOLOR_OK\033[0m\n'; cat`,
  ]);

  const control = spawn("rmux", [...rmuxArgs, "-C", "attach-session", "-t", sessionName], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  control.stdout.on("data", (chunk) => {
    stdout += chunk.toString("binary");
  });
  control.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  const sendControl = (command) => {
    control.stdin.write(`${command}\n`);
  };

  setTimeout(() => {
    sendControl(String.raw`send-keys -t ${sessionName} "RMUX_INPUT_OK" Enter`);
  }, 250);
  setTimeout(() => {
    sendControl("refresh-client -C 100x30");
  }, 500);
  setTimeout(() => {
    sendControl("kill-server");
  }, 750);

  const exitCode = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      control.kill("SIGTERM");
      resolve(124);
    }, 3_000);
    control.on("close", (code) => {
      clearTimeout(timer);
      resolve(code ?? 0);
    });
  });

  cleanup();

  const outputBuffers = stdout
    .split(/\n/)
    .map((line) => line.match(/^%output\s+\S+\s+(.*)$/)?.[1])
    .filter(Boolean)
    .map(decodeTmuxOctalPayload);
  const rawOutput = Buffer.concat(outputBuffers).toString("utf8");
  const sawTruecolor = rawOutput.includes("\x1b[38;2;12;200;120mRMUX_TRUECOLOR_OK");
  const sawInput = rawOutput.includes("RMUX_INPUT_OK");
  const sawResize = stdout.includes("%layout-change") && stdout.includes("100x30");

  const result = {
    version,
    socketName,
    exitCode,
    sawTruecolor,
    sawInput,
    sawResize,
    outputLines: stdout.split(/\n/).filter(Boolean).length,
    stderr: stderr.trim(),
  };

  console.log(JSON.stringify(result, null, 2));
  if (exitCode !== 0 || !sawTruecolor || !sawInput || !sawResize) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  cleanup();
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
