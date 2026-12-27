import { constants } from "node:fs";
import { mkdir, open, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { primitiveJson } from "./primitives-store";

/** A mounted request directory also works in containers with networking disabled. */
export async function createScriptPrimitiveBridge(input: {
  directory: string;
  invoke: (operation: string, request: Record<string, unknown>) => Promise<unknown>;
  signal: AbortSignal;
}) {
  const directory = join(input.directory, "rpc");
  await mkdir(directory, { mode: 0o700 });
  let polling = false;
  let closed = false;
  const poll = async () => {
    if (polling || closed) return;
    polling = true;
    try {
      const names = (await readdir(directory))
        .filter((name) => /^request\.[a-zA-Z0-9]+\.json$/.test(name))
        .slice(0, 100);
      for (const name of names) {
        if (closed || input.signal.aborted) break;
        const path = join(directory, name);
        const resultPath = path.slice(0, -5);
        try {
          const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
          let body: string;
          try {
            if (!(await file.stat()).isFile())
              throw new Error("Expected a regular primitive request file.");
            const buffer = Buffer.alloc(1024 * 1024 + 1);
            const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
            if (bytesRead > 1024 * 1024) throw new Error("Primitive request exceeds 1 MiB.");
            body = buffer.subarray(0, bytesRead).toString("utf8");
          } finally {
            await file.close();
          }
          const value = JSON.parse(body) as { operation?: unknown; request?: unknown };
          if (
            typeof value.operation !== "string" ||
            !value.request ||
            typeof value.request !== "object" ||
            Array.isArray(value.request)
          )
            throw new Error("Malformed primitive request.");
          const result = await input.invoke(
            value.operation,
            value.request as Record<string, unknown>,
          );
          if (closed || input.signal.aborted) break;
          await writeFile(`${resultPath}.result`, primitiveJson(result ?? null), {
            flag: "wx",
            mode: 0o600,
          });
        } catch (error) {
          await writeFile(`${resultPath}.error`, String(error), { flag: "wx", mode: 0o600 }).catch(
            () => undefined,
          );
        } finally {
          await rm(path, { force: true });
        }
      }
    } finally {
      polling = false;
    }
  };
  const timer = setInterval(() => void poll().catch(() => undefined), 20);
  timer.unref?.();
  return {
    directory,
    stop() {
      closed = true;
      clearInterval(timer);
    },
  };
}

export const WORKFLOW_PRIMITIVE_CLI = `#!/bin/sh
set -eu
case "\${1:-}" in context|state.read|state.list|state.history|state.commit|event.deliver|script.publish|artifact.publish|artifact.list|artifact.read|approval.publish) ;; *) printf '%s\\n' 'Unknown workflow primitive operation' >&2; exit 2;; esac
: "\${WORKFLOW_RPC_DIR:?Workflow primitive bridge is unavailable}"
request_path=$(mktemp "$WORKFLOW_RPC_DIR/request.XXXXXXXXXXXX")
trap 'rm -f "$request_path" "$request_path.json" "$request_path.result" "$request_path.error"' EXIT HUP INT TERM
request_body='{}'
if [ "$#" -ge 2 ]; then request_body=$2; fi
printf '{"operation":"%s","request":%s}' "$1" "$request_body" > "$request_path"
mv "$request_path" "$request_path.json"
while [ ! -f "$request_path.result" ] && [ ! -f "$request_path.error" ]; do sleep 0.05; done
if [ -f "$request_path.error" ]; then cat "$request_path.error" >&2; exit 1; fi
cat "$request_path.result"
`;
export const WORKFLOW_TYPESCRIPT_HELPER = `import {execFile} from 'node:child_process';
export function workflowPrimitive(operation, request = {}) { return new Promise((resolve, reject) => {
  execFile(process.env.WORKFLOW_CLI_PATH, [operation, JSON.stringify(request)], {maxBuffer: 8 * 1024 * 1024}, (error, stdout, stderr) => {
    if (error) reject(new Error(stderr || error.message)); else { try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); } }
  });
}); }
`;
export const WORKFLOW_PYTHON_HELPER = `import json, os, subprocess
def workflow_primitive(operation, request=None):
    result = subprocess.run([os.environ['WORKFLOW_CLI_PATH'], operation, json.dumps(request or {})], capture_output=True, text=True, check=False)
    if result.returncode: raise RuntimeError(result.stderr)
    return json.loads(result.stdout)
`;
