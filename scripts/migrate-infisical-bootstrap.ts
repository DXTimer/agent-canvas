/** Retire only a verified operator bootstrap pair; never import it as app data. */
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { open, rename, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { InfisicalHostRuntime } from "../packages/daemon/src/secrets/infisical-host-runtime";

const keys = ["INFISICAL_CLIENT_ID", "INFISICAL_CLIENT_SECRET"] as const;

async function ownedSource(filename: string) {
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || info.size > 1024 * 1024)
      throw new Error("Bootstrap source must be an owned regular file within the size limit.");
    return { content: await file.readFile("utf8"), dev: info.dev, ino: info.ino };
  } finally {
    await file.close();
  }
}

export async function retireOperatorBootstrap(
  filename: string,
  runtime = new InfisicalHostRuntime(),
  connection = "default",
) {
  const path = resolve(filename);
  const original = await ownedSource(path);
  const values = parseEnv(original.content);
  const operator = await runtime.connection(connection, true);
  const host = await runtime.connection(connection);
  if (
    !values.INFISICAL_CLIENT_ID ||
    !values.INFISICAL_CLIENT_SECRET ||
    values.INFISICAL_CLIENT_ID !== operator.clientId ||
    values.INFISICAL_CLIENT_SECRET !== operator.clientSecret
  )
    throw new Error(
      "Bootstrap source does not match the separately protected operator credential.",
    );
  if (host.clientId === operator.clientId)
    throw new Error("Enroll a distinct runtime identity before retiring the operator source.");

  const found = new Set<string>();
  const lines = original.content.split(/(?<=\n)/);
  const retained = lines
    .filter((line) => {
      const key = line.match(
        /^\s*(?:export\s+)?(INFISICAL_CLIENT_ID|INFISICAL_CLIENT_SECRET)\s*=/,
      )?.[1];
      if (!key) return true;
      // Refuse multiline or conflicting duplicate assignments; never leave part
      // of a credential behind or rewrite unrelated local values.
      if (parseEnv(line)[key] !== values[key] || found.has(key))
        throw new Error("Bootstrap source must contain one single-line assignment per credential.");
      found.add(key);
      return false;
    })
    .join("");
  if (found.size !== keys.length)
    throw new Error("Bootstrap source assignment format is unsupported.");
  const remaining = parseEnv(retained);
  const expected = Object.keys(values).filter(
    (key) => !keys.includes(key as (typeof keys)[number]),
  );
  if (
    Object.keys(remaining).length !== expected.length ||
    expected.some((key) => remaining[key] !== values[key])
  )
    throw new Error("Retiring bootstrap assignments would change unrelated local values.");

  // Force a real authentication with the protected copy, not a cached token.
  await runtime.accessToken(connection, true, true);
  const latest = await ownedSource(path);
  if (
    latest.content !== original.content ||
    latest.dev !== original.dev ||
    latest.ino !== original.ino
  )
    throw new Error("Bootstrap source changed during verification; nothing was removed.");
  const temporary = `${path}.${randomUUID()}.tmp`;
  const output = await open(temporary, "wx", 0o600);
  try {
    await output.writeFile(retained);
    await output.sync();
    await output.close();
    const current = await ownedSource(path);
    if (
      current.dev !== original.dev ||
      current.ino !== original.ino ||
      current.content !== original.content
    )
      throw new Error("Bootstrap source was replaced during verification; nothing was removed.");
    await rename(temporary, path);
  } finally {
    await output.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
  }
  return { retiredKeys: [...keys], retainedKeys: expected, protectedOperatorVerified: true };
}

if (import.meta.main) {
  try {
    if (!process.argv.includes("--retire") || !process.argv[2] || process.argv[2].startsWith("--"))
      throw new Error(
        "Supply the exact source file and --retire to remove a verified operator bootstrap pair.",
      );
    console.log(JSON.stringify(await retireOperatorBootstrap(process.argv[2])));
  } catch (error) {
    console.error(
      error instanceof SyntaxError
        ? "Invalid bootstrap metadata."
        : error instanceof Error
          ? error.message
          : "Bootstrap migration failed.",
    );
    process.exitCode = 1;
  }
}
