import { describe, expect, test } from "bun:test";
import { resolveMiseShimPath } from "./commands";

describe("mise command resolution", () => {
  test("resolves a shim before a session replaces HOME", () => {
    const calls: Array<[string, string]> = [];
    expect(
      resolveMiseShimPath("codex", "/host/.local/share/mise/shims/codex", {
        realpath: () => "/host/.local/bin/mise",
        resolve: (misePath, command) => {
          calls.push([misePath, command]);
          return "/host/.local/share/mise/installs/node/24/bin/codex\n";
        },
        exists: () => true,
      }),
    ).toBe("/host/.local/share/mise/installs/node/24/bin/codex");
    expect(calls).toEqual([["/host/.local/bin/mise", "codex"]]);
  });

  test("keeps ordinary paths and unusable mise resolutions unchanged", () => {
    expect(resolveMiseShimPath("codex", "/usr/local/bin/codex")).toBe("/usr/local/bin/codex");
    expect(
      resolveMiseShimPath("codex", "/host/.local/share/mise/shims/codex", {
        realpath: () => "/host/.local/bin/mise",
        resolve: () => "relative/codex",
        exists: () => true,
      }),
    ).toBe("/host/.local/share/mise/shims/codex");
  });
});
