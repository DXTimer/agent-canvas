# Codex app-server protocol

Generated from `@openai/codex@0.156.1` with experimental fields enabled, matching
the adapter's `initialize` capabilities. These are wire types, not a declaration
that Canvas implements every native feature.

To refresh, install the exact CLI release in a temporary directory, then run
from the repository root (replace `/path/to/codex` with that binary):

```sh
rtk proxy /path/to/codex app-server generate-ts --experimental --out /tmp/codex-protocol
rtk proxy bunx prettier --write --ignore-path /dev/null --config .prettierrc.json /tmp/codex-protocol
```

Replace this directory's generated `.ts` files with the output, including
removing files the generator no longer emits. Preserve this README. Update
`codex-known-notifications.ts`, run typecheck and adapter tests, and validate
changed behavior with the real release before recording acceptance. Exact
checkpoint relocation requires its separate isolated-home live test before
adding a release to `VERIFIED_CODEX_EXACT_CHECKPOINT_VERSIONS`.

Reference: [OpenAI app-server documentation](https://learn.chatgpt.com/docs/app-server).
