import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectManagedPsql } from "./managed-cli";

const temporaryDirectories: string[] = [];
const originalPath = process.env.PATH;

afterEach(() => {
  process.env.PATH = originalPath;
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("accepts a runnable CLI regardless of who installed it and records its identity", () => {
  const directory = mkdtempSync(join(tmpdir(), "agent-canvas-managed-cli-"));
  temporaryDirectories.push(directory);
  const executable = join(directory, "psql");
  writeFileSync(executable, "#!/bin/sh\necho 'psql (PostgreSQL) 17.9'\n", { mode: 0o755 });
  chmodSync(executable, 0o555);
  process.env.PATH = directory;

  expect(inspectManagedPsql()).toMatchObject({
    command: "psql",
    executablePath: realpathSync(executable),
    version: "psql (PostgreSQL) 17.9",
    sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
});
