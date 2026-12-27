/**
 * Reader and classifier for a worktree's `.env.preview`.
 *
 * The generated env file is a richer resource manifest than the ledger: penv's
 * `names` map is empty whenever a repo builds a resource name itself rather
 * than through `penv get name`, but the resulting `DATABASE_URL` is always
 * written here. So resources are read from this file and only cross-checked
 * against the ledger.
 *
 * THESE FILES CARRY PLAINTEXT CREDENTIALS. Classification and masking happen
 * here, in the daemon. `PreviewResource.label` is what the UI renders.
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  classifyPreviewResource,
  sortPreviewResources,
  type PreviewResource,
} from "@agent-canvas/shared";

export const PREVIEW_ENV_FILE = ".env.preview";

export function previewEnvFilePath(repoRoot: string): string {
  return join(repoRoot, PREVIEW_ENV_FILE);
}

/**
 * Keys that are configuration rather than allocation. They are real values the
 * env uses, but listing them as "resources this environment owns" is noise —
 * they point at shared infrastructure or toggle behavior.
 */
// OVERMIND_* is supervisor plumbing, not a resource the environment owns: the
// services section is built from it, so listing it again is noise.
const NOISE_KEY = /^(ENABLE_|DISABLE_|OVERMIND_|.*_ENABLED$|CORS_ORIGINS$|.*_GUARD$)/u;

/** Empty assignments carry no information; a repo uses them to switch a service off. */
function isInteresting(key: string, value: string): boolean {
  return value.length > 0 && !NOISE_KEY.test(key);
}

/**
 * Parse the `KEY=VALUE` lines penv's `penv env` writes.
 *
 * Not a general dotenv parser: penv writes plain unquoted assignments, one per
 * line, with `#` comments. Surrounding quotes are stripped because a repo's own
 * `provision.sh` may add them, but no escape processing is attempted — the
 * value is passed through verbatim so that what we display is what the app got.
 */
export function parsePreviewEnvFile(contents: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const rawLine of contents.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) continue;
    let value = line.slice(separator + 1).trim();
    if (value.length >= 2 && /^(".*"|'.*')$/su.test(value)) value = value.slice(1, -1);
    values.set(key, value);
  }
  return values;
}

export type PreviewEnvFile = {
  exists: boolean;
  path: string;
  values: Map<string, string>;
  resources: PreviewResource[];
};

export async function readPreviewEnvFile(repoRoot: string): Promise<PreviewEnvFile> {
  const path = previewEnvFilePath(repoRoot);
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch {
    return { exists: false, path, values: new Map(), resources: [] };
  }

  const values = parsePreviewEnvFile(contents);
  const resources = sortPreviewResources(
    [...values.entries()]
      .filter(([key, value]) => isInteresting(key, value))
      .map(([key, value]) => classifyPreviewResource(key, value, existsSync)),
  );
  return { exists: true, path, values, resources };
}
