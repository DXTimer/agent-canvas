import { test, expect } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverClaudeSkills, claudeSkillDispatch } from "./claude-skills";
test("Claude skills retain native directory identity, precedence, disabled overrides and final slash expansion", async () => {
  const dir = await mkdtemp(join(tmpdir(), "canvas-claude-skills-")),
    home = join(dir, "home"),
    cwd = join(dir, "project");
  try {
    for (const root of [
      join(home, "skills/selected"),
      join(cwd, ".claude/skills/selected"),
      join(cwd, ".claude/skills/hidden"),
      join(cwd, ".claude/skills/disabled"),
    ]) {
      await mkdir(root, { recursive: true });
      await writeFile(
        join(root, "SKILL.md"),
        "---\nname: ignored-alias\ndescription: Description\n---\nBody",
      );
    }
    await writeFile(
      join(cwd, ".claude/skills/hidden/SKILL.md"),
      "---\nuser-invocable: no\n---\nHidden",
    );
    await writeFile(
      join(cwd, ".claude/settings.json"),
      '{// comment\n"skillOverrides":{"disabled":"off"},}',
    );
    const skills = await discoverClaudeSkills(cwd, { CLAUDE_CONFIG_DIR: home });
    expect(skills.find((s) => s.name === "selected")?.path).toBe(
      join(home, "skills/selected/SKILL.md"),
    );
    expect(skills.find((s) => s.name === "disabled")?.enabled).toBe(false);
    expect(skills.find((s) => s.name === "hidden")?.userInvocable).toBe(false);
    expect(claudeSkillDispatch({ text: "Before $selected after" }, skills)).toEqual({
      leadingText: "Before",
      commandText: "/selected after",
    });
    expect(claudeSkillDispatch({ text: "$HOME remains prose" }, skills)).toBeUndefined();
    expect(
      claudeSkillDispatch(
        { text: "Work", skills: [skills.find((s) => s.name === "selected")!] },
        skills,
      ),
    ).toEqual({ leadingText: "Work", commandText: "/selected" });
    expect(() =>
      claudeSkillDispatch(
        { text: "Work", skills: [skills.find((s) => s.name === "disabled")!] },
        skills,
      ),
    ).toThrow("disabled");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
