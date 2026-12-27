export const WT_WORKTREE_SKILL_NAME = "wt-worktrees";

export const WT_WORKTREE_SKILL = `---
name: wt-worktrees
description: Provision and manage Git worktrees with the host's wt CLI when wt is available, especially for repositories containing .wt/worktrees.json.
---

# wt worktree provisioner

Use \`wt\` instead of raw \`git worktree\` when \`command -v wt\` succeeds.
If the repository contains \`.wt/worktrees.json\`, raw Git bypasses its setup
and teardown contract.

Always pass \`--json\` for programmatic use.
Agent Canvas exposes the resolved executable as \`$AGENT_CANVAS_WT_PATH\` when
available. Prefer that absolute path when \`command -v wt\` does not find the
CLI in the inherited PATH.

## Commands

\`\`\`bash
wt create --project <repo-root> --branch <branch> --path <absolute-path> --json
wt setup [branch-or-path] --json
wt list --project <repo-root> --json
wt exists --project <repo-root> --branch <branch> --json
wt path --project <repo-root> --branch <branch> --json
wt remove <branch-or-path> --project <repo-root> --force --json
\`\`\`

Use \`wt setup --json\` from an existing worktree created without provisioning.
Do not run \`wt create\` for a path that already exists.

## Result contract

Create results:

\`\`\`json
{
  "path": "/absolute/worktree/path",
  "branch": "feature/name",
  "created": true,
  "branchCreated": true,
  "setupWarnings": [
    { "command": "...", "exitCode": 1, "stderr": "..." }
  ],
  "setupErrors": [
    { "command": "...", "exitCode": 1, "stderr": "..." }
  ]
}
\`\`\`

Setup results:

\`\`\`json
{
  "path": "/absolute/worktree/path",
  "branch": "feature/name",
  "symlinks": { "linked": 0, "skipped": 0 },
  "setupCommands": 3,
  "setupWarnings": [],
  "setupErrors": []
}
\`\`\`

Treat any \`setupErrors\` as incomplete provisioning. Surface warnings and
errors to the user; a worktree merely existing is not proof that setup worked.

## Repository configuration

\`.wt/worktrees.json\` supports:

\`\`\`json
{
  "setup-worktree": ["command"],
  "teardown-worktree": ["command"],
  "symlinks": {
    "patterns": ["glob"],
    "exclude": ["glob"]
  },
  "services": {
    "name": {
      "start": "command",
      "stop": "command",
      "check": "command",
      "logs": "command"
    }
  },
  "modifiers": {
    "name": "command"
  }
}
\`\`\`

Setup and teardown commands are repository code. Run them only within the
session's approved, trusted repository scope.
`;
