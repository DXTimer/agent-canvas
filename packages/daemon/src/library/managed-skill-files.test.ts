import { afterEach, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeManagedSkillPayload } from "./managed-skill-files";

const cleanup: string[] = [];

afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

test("managed skill asset ids cannot escape the storage root", () => {
  const root = join(tmpdir(), `agent-canvas-managed-path-${crypto.randomUUID()}`);
  const escaped = join(root, "escaped-asset");
  cleanup.push(root);

  expect(() =>
    writeManagedSkillPayload({
      dataDir: join(root, "data"),
      assetId: "../../../escaped-asset",
      replace: false,
      payload: {
        name: "unsafe",
        desc: "unsafe",
        files: [{ path: "SKILL.md", content: Buffer.from("unsafe").toString("base64") }],
      },
    }),
  ).toThrow("Unsafe managed skill asset id");
  expect(existsSync(escaped)).toBe(false);
});
