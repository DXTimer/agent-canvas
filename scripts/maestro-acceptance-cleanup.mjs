import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename } from "node:path";

function processes() {
  const rows = execFileSync("ps", ["-axo", "pid=,ppid=,args="], { encoding: "utf8" });
  return new Map(
    rows.split("\n").flatMap((row) => {
      const match = row.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
      return match ? [[Number(match[1]), { parent: Number(match[2]), args: match[3] }]] : [];
    }),
  );
}

// PTY supervisors and harness app-server daemons can detach from the daemon's
// process group. Clean only runtimes belonging to this isolated acceptance run.
// This is deliberately separate from restart(), which must preserve workers.
export async function cleanupAcceptanceRuntimes(directory) {
  const root = realpathSync(directory);
  if (!/^maestro-(?:live|ui)-[a-zA-Z0-9]+$/.test(basename(root)))
    throw new Error("Refusing runtime cleanup outside an isolated acceptance directory.");
  const table = processes();
  const ancestors = new Set([process.pid]);
  for (let pid = process.pid; table.has(pid); ) {
    pid = table.get(pid).parent;
    if (ancestors.has(pid)) break;
    ancestors.add(pid);
  }
  const prefixes = [root, root.replace(/^\/private\/var\//, "/var/")].map(
    (path) => `${path}/state/runtime/`,
  );
  const targets = new Set(
    [...table]
      .filter(([pid, row]) => !ancestors.has(pid) && prefixes.some((p) => row.args.includes(p)))
      .map(([pid]) => pid),
  );
  let changed = true;
  while (changed) {
    changed = false;
    for (const [pid, row] of table) {
      if (!ancestors.has(pid) && !targets.has(pid) && targets.has(row.parent)) {
        targets.add(pid);
        changed = true;
      }
    }
  }
  // Include an orphan rmux supervisor only when all of its children belong to
  // this run. Other projects' terminals and shared supervisors stay untouched.
  for (const pid of [...targets]) {
    const parent = table.get(pid).parent;
    const supervisor = table.get(parent);
    if (supervisor?.parent !== 1 || !/^(?:\S*\/)?rmux-daemon(?:\s|$)/.test(supervisor.args))
      continue;
    const children = [...table].filter(([, row]) => row.parent === parent);
    if (children.every(([child]) => targets.has(child))) targets.add(parent);
  }
  const signal = (pid, name, current) => {
    // Avoid signaling a recycled PID or a process that changed identity.
    if (current.get(pid)?.args !== table.get(pid)?.args) return;
    try {
      process.kill(pid, name);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  };
  for (const pid of targets) signal(pid, "SIGTERM", table);
  const deadline = Date.now() + 3000;
  let current = processes();
  while (
    [...targets].some((pid) => current.get(pid)?.args === table.get(pid)?.args) &&
    Date.now() < deadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    current = processes();
  }
  for (const pid of targets) signal(pid, "SIGKILL", current);
  if (targets.size) await new Promise((resolve) => setTimeout(resolve, 100));
  current = processes();
  const remaining = [...targets].filter((pid) => current.get(pid)?.args === table.get(pid)?.args);
  if (remaining.length)
    throw new Error(`Acceptance runtimes did not exit: ${remaining.join(", ")}`);
  return { terminated: targets.size };
}
