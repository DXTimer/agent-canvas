import { afterEach, expect, test } from "bun:test";
import { appendFile, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findClaudeNativeTranscript } from "./claude-native-transcript";
import { createClaudeSessionDiscovery } from "./claude-session-discovery";
import { createClaudeTranscriptIngestor } from "../../terminal/claude-transcript-ingestion";

const nativeId = "8bd12549-c280-4606-8680-e75a7dc7fa0d";
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function fixture() {
  const configDir = await mkdtemp(join(tmpdir(), "claude-transcript-discovery-"));
  directories.push(configDir);
  const project = join(configDir, "projects", "opaque-project-key");
  await mkdir(project, { recursive: true });
  return { configDir, path: join(project, `${nativeId}.jsonl`) };
}

test("transcript locator scans native IDs under the exact profile and refuses ambiguous copies or symlinks", async () => {
  const f = await fixture();
  expect(await findClaudeNativeTranscript(f.configDir, "../unsafe")).toBeUndefined();
  expect(await findClaudeNativeTranscript(f.configDir, nativeId)).toBeUndefined();
  await writeFile(f.path, "");
  expect(await findClaudeNativeTranscript(f.configDir, nativeId)).toBe(f.path);
  const duplicate = join(f.configDir, "projects", "other-project");
  await mkdir(duplicate);
  await writeFile(join(duplicate, `${nativeId}.jsonl`), "");
  expect(await findClaudeNativeTranscript(f.configDir, nativeId)).toBeUndefined();
  await rm(duplicate, { recursive: true });
  await rm(f.path);
  const outside = join(f.configDir, "outside.jsonl");
  await writeFile(outside, "");
  await symlink(outside, f.path);
  expect(await findClaudeNativeTranscript(f.configDir, nativeId)).toBeUndefined();
});

test("external transcript polling reuses real incremental ingestion without hooks or repeated usage", async () => {
  const f = await fixture();
  const line = (id: string) =>
    `${JSON.stringify({
      type: "assistant",
      message: {
        id,
        content: [{ type: "text", text: id }],
        usage: { input_tokens: 1, output_tokens: 2 },
      },
    })}\n`;
  await writeFile(f.path, line("one"));
  const usage: unknown[] = [];
  const messages: unknown[] = [];
  const ingestor = createClaudeTranscriptIngestor({
    transcriptSeen: new Map(),
    recordEvent: () => {},
    eventAlreadyRecorded: () => false,
    recordUsageBatch: async (entries) => {
      usage.push(...entries);
    },
    onTranscriptEntry: (_sessionId, entry) => {
      messages.push(entry);
    },
  });
  const service = createClaudeSessionDiscovery({
    hostId: "host",
    profiles: [{ configDir: f.configDir }],
    managedSessions: () => [
      {
        sessionId: "canvas",
        nativeSessionId: nativeId,
        configDir: f.configDir,
        observeTranscript: true,
      },
    ],
    emitObservation: () => {},
    ingestTranscript: ingestor.ingestClaudeTranscript,
    readRegistry: async () => [],
    readAgents: async () => [],
  });
  await service.refreshRegistry();
  await service.refreshTranscripts();
  expect(messages).toHaveLength(1);
  expect(usage).toHaveLength(1);
  await service.refreshRegistry();
  await service.refreshTranscripts();
  expect(messages).toHaveLength(1);
  expect(usage).toHaveLength(1);
  await appendFile(f.path, line("two"));
  await service.refreshRegistry();
  await service.refreshTranscripts();
  expect(messages).toHaveLength(2);
  expect(usage).toHaveLength(2);
  service.stop();
});
