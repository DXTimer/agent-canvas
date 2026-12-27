import os from "node:os";
import { statfsSync } from "node:fs";
import type { HostResources } from "@agent-canvas/shared";

export function hostResources(dataDir: string, activeSessions: number): HostResources {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const cpuCount = Math.max(1, os.cpus().length);
  const cpuLoad = Math.min(1, Math.max(0, os.loadavg()[0] / cpuCount));
  const loadAverage = os.loadavg() as [number, number, number];
  const processMemory = process.memoryUsage();
  const disk = diskDetails(dataDir);
  return {
    cpuPercent: Math.round(cpuLoad * 100),
    memoryPercent: Math.round(((totalMem - freeMem) / totalMem) * 100),
    activeSessions,
    load: Math.min(1, Math.max(cpuLoad, activeSessions / 4)),
    cpuCount,
    loadAverage,
    memoryTotalBytes: totalMem,
    memoryAvailableBytes: freeMem,
    ...disk,
    daemonRssBytes: processMemory.rss,
    daemonHeapUsedBytes: processMemory.heapUsed,
    uptimeSeconds: Math.round(os.uptime()),
  };
}

/**
 * Total, used and available, from one syscall.
 *
 * `statfsSync` already reports available blocks, so the free-space figure was
 * being fetched twice: once here, and once by spawning `df -k` on the same
 * path. A CPU profile of a serving daemon attributed a third of its
 * `spawnSync` time — over a second per twenty — to that subprocess, on the
 * heartbeat, every tick. The two figures were verified to agree to the tenth of
 * a gigabyte, which is the precision the field carries.
 */
function diskDetails(
  path: string,
): Pick<HostResources, "diskTotalGb" | "diskUsedPercent" | "diskAvailableGb"> {
  try {
    const stats = statfsSync(path);
    const blockSize = Number(stats.bsize);
    const totalBytes = Number(stats.blocks) * blockSize;
    const availableBytes = Number(stats.bavail) * blockSize;
    return {
      diskTotalGb: Math.round((totalBytes / 1024 ** 3) * 10) / 10,
      diskUsedPercent:
        totalBytes > 0 ? Math.round(((totalBytes - availableBytes) / totalBytes) * 100) : 0,
      diskAvailableGb: Math.max(0, Math.round((availableBytes / 1024 ** 3) * 10) / 10),
    };
  } catch {
    // Unreadable path: report zero free rather than a missing field, which is
    // what the `df` version returned and what the fleet view renders.
    return { diskAvailableGb: 0 };
  }
}
