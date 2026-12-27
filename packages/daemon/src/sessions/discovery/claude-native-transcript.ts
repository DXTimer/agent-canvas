import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

/** Native IDs are scoped to a profile; project slug reconstruction is deliberately avoided. */
export async function findClaudeNativeTranscript(configDir: string, nativeSessionId: string) {
  if (!/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(nativeSessionId))
    return undefined;
  const directory = join(configDir, "projects");
  const projects = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const matches: string[] = [];
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const path = join(directory, project.name, `${nativeSessionId}.jsonl`);
    const stat = await lstat(path).catch(() => undefined);
    if (stat?.isFile()) matches.push(path);
    // A copied conversation can occur under more than one workspace. Do not
    // silently select the wrong history; an owning-runtime path is required then.
    if (matches.length > 1) return undefined;
  }
  return matches[0];
}
