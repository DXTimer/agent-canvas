export const WT_PROJECT_PROVISIONING_PROMPT = `Configure wt worktree provisioning for this project.

Analyze the repository's package manager, setup instructions, ignored local files, development services, and existing project guidance. Create a valid .wt/worktrees.json at the repository root with only the configuration this project actually needs:

- setup-worktree: ordered commands required for a fresh worktree
- symlinks.patterns and optional symlinks.exclude: local files that should safely be shared from the main checkout
- services: start, stop, check, and optional logs commands for services that cannot run concurrently unchanged
- modifiers: useful project-specific wt run hooks

Use strict JSON. Do not copy secrets into the file, create or remove a worktree, or invent services without repository evidence. Prefer a minimal configuration, validate the JSON, and report what you configured.`;
