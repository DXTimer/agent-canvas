import { expect, test } from "bun:test";
import { hostResources } from "./resources";

test("host diagnostics report bounded system, disk, and daemon process metrics", () => {
  const resources = hostResources(process.cwd(), 3);
  expect(resources.cpuPercent).toBeGreaterThanOrEqual(0);
  expect(resources.cpuPercent).toBeLessThanOrEqual(100);
  expect(resources.memoryPercent).toBeGreaterThanOrEqual(0);
  expect(resources.memoryPercent).toBeLessThanOrEqual(100);
  expect(resources.cpuCount).toBeGreaterThan(0);
  expect(resources.loadAverage).toHaveLength(3);
  expect(resources.memoryTotalBytes).toBeGreaterThan(0);
  expect(resources.memoryAvailableBytes).toBeGreaterThanOrEqual(0);
  expect(resources.daemonRssBytes).toBeGreaterThan(0);
  expect(resources.daemonHeapUsedBytes).toBeGreaterThan(0);
  expect(resources.uptimeSeconds).toBeGreaterThan(0);
  if (resources.diskUsedPercent !== undefined) {
    expect(resources.diskUsedPercent).toBeGreaterThanOrEqual(0);
    expect(resources.diskUsedPercent).toBeLessThanOrEqual(100);
    expect(resources.diskTotalGb).toBeGreaterThan(0);
  }
});
