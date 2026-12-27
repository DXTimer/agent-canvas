import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonReleaseMetadata, UpdateHostDaemonRequest } from "@agent-canvas/shared";
import { remoteRollbackScript, remoteServiceScript } from "./remote-daemon-scripts";

const release: DaemonReleaseMetadata = {
  id: "1.0.0-test",
  version: "1.0.0",
  gitSha: "test",
  createdAt: "2026-07-14T00:00:00.000Z",
  sha256: "abc123",
};

const request: UpdateHostDaemonRequest = {
  sshUser: "operator",
  sshAuth: { kind: "key", keyPathOrValue: "~/.ssh/id_rsa" },
};

describe("remoteServiceScript", () => {
  for (const scenario of [
    {
      name: "preserves configured roots when omitted",
      previous: "'/old/project:/old/work trees'",
      roots: undefined,
      expected: "'/old/project:/old/work trees'",
    },
    {
      name: "keeps an absent roots ceiling absent",
      previous: undefined,
      roots: undefined,
      expected: undefined,
    },
    {
      name: "preserves an empty existing ceiling when omitted",
      previous: "''",
      roots: undefined,
      expected: "''",
    },
    {
      name: "replaces roots when explicitly supplied",
      previous: "'/old/project'",
      roots: ["/new/project"],
      expected: "'/new/project'",
    },
    {
      name: "retains an explicitly empty ceiling",
      previous: "'/old/project'",
      roots: [],
      expected: "''",
    },
  ]) {
    test(scenario.name, () => {
      const root = mkdtempSync(join(tmpdir(), "ac-remote-env-"));
      try {
        const installDir = join(root, "daemon");
        const home = join(root, "home");
        const payload = join(root, "payload");
        mkdirSync(join(home, ".local", "bin"), { recursive: true });
        mkdirSync(join(installDir, "tmp"), { recursive: true });
        mkdirSync(join(payload, "bin"), { recursive: true });
        for (const binary of [
          "agent-canvas",
          "agent-canvas-daemon",
          "agent-canvas-skills-host",
          "skills-manager-cli",
        ]) {
          const path = join(payload, "bin", binary);
          writeFileSync(path, "#!/bin/sh\nexit 0\n");
          chmodSync(path, 0o700);
        }
        const rmux = join(home, ".local", "bin", "rmux");
        writeFileSync(rmux, "#!/bin/sh\nexit 0\n");
        chmodSync(rmux, 0o700);
        const envPath = join(installDir, "daemon.env");
        writeFileSync(
          envPath,
          `DO_NOT_COPY=sentinel\n${scenario.previous === undefined ? "" : `AGENT_CANVAS_ALLOWED_ROOTS=${scenario.previous}\n`}`,
        );
        execFileSync("tar", [
          "-czf",
          join(installDir, "tmp", "agent-canvas-daemon.tgz"),
          "-C",
          payload,
          ".",
        ]);
        const script = remoteServiceScript(release, {
          ...request,
          installDir,
          trust: scenario.roots === undefined ? undefined : { approvedRoots: scenario.roots },
        });
        // Execute the real install/environment section without starting a service.
        const end = script.indexOf("\nENV\n") + "\nENV\n".length;
        expect(end).toBeGreaterThan("\nENV\n".length);
        execFileSync("/bin/sh", ["-c", script.slice(0, end)], {
          env: { ...process.env, HOME: home },
        });
        const generated = readFileSync(envPath, "utf8");
        expect(
          generated.split("\n").find((line) => line.startsWith("AGENT_CANVAS_ALLOWED_ROOTS=")),
        ).toBe(
          scenario.expected === undefined
            ? undefined
            : `AGENT_CANVAS_ALLOWED_ROOTS=${scenario.expected}`,
        );
        expect(generated).not.toContain("DO_NOT_COPY");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("preserves a protected secrets file and sources it after daemon defaults", () => {
    const script = remoteServiceScript(release, request);

    expect(script).toContain('secrets_env="$install_dir/secrets.env"');
    expect(script).toContain('install -m 600 /dev/null "$secrets_env"');
    expect(script).toContain('chmod 600 "$secrets_env"');
    expect(script).toContain('. "$install_dir/daemon.env"');
    expect(script).toContain('. "$install_dir/secrets.env"');
    expect(script.indexOf('. "$install_dir/secrets.env"')).toBeGreaterThan(
      script.indexOf('. "$install_dir/daemon.env"'),
    );
  });

  test("uses the normal Claude profile and stored login on Darwin", () => {
    const script = remoteServiceScript(release, request, "", { macOSHostApp: true });

    expect(script).toContain('if [ "$os" = "Darwin" ]; then');
    expect(script).toContain('claude_config_setting=""');
    expect(script).toContain('claude_auth_mode="AGENT_CANVAS_CLAUDE_AUTH_MODE=default"');
    expect(script).not.toContain("CLAUDE_SECURESTORAGE_CONFIG_DIR=");
    expect(script).toContain('if [ "$os" != "Darwin" ]; then');
    expect(script).toContain('cp -p "$HOME/.claude.json" "$claude_config/.claude.json"');
    expect(script).toContain('cp -p "$HOME/.claude/settings.json" "$claude_config/settings.json"');
    expect(script).toContain('ln -s "$HOME/.claude/projects" "$claude_config/projects"');
    expect(script).toContain('cp -R "$HOME/.claude/projects/." "$claude_config/projects/"');
    expect(script).toContain(
      '/usr/bin/rsync -a --ignore-existing "$legacy_claude_projects/" "$HOME/.claude/projects/"',
    );
    expect(script).not.toContain('.credentials.json" "$claude_config');
    expect(script).toContain("(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN)");
    expect(script).toContain('mv -f "$filtered_secrets" "$secrets_env"');
    expect(script).toContain("unset __CFBundleIdentifier XPC_SERVICE_NAME XPC_FLAGS");
  });

  test("uses the macOS host app instead of recreating the legacy LaunchAgent", () => {
    const script = remoteServiceScript(release, request, "", { macOSHostApp: true });

    expect(script).toContain("has_macos_host_app='1'");
    expect(script).toContain('launchctl bootout "gui/$(id -u)" "$plist"');
    expect(script).toContain('mv -f "$plist" "$plist.disabled"');
    expect(script).toContain('ditto -x -k "$install_dir/tmp/agent-canvas-host.zip"');
    expect(script).toContain('open -gj "$host_app" --args --register-login-item --take-ownership');
    expect(script).not.toContain("<key>KeepAlive</key>");
    expect(script).not.toContain("launchctl load");
  });

  test("relaunches the macOS host app when rolling back a daemon release", () => {
    const script = remoteRollbackScript();

    expect(script).toContain('killall "Agent Canvas Host"');
    expect(script).toContain('open -gj "$HOME/Applications/Agent Canvas Host.app"');
    expect(script).not.toContain("launchctl load");
  });
});
