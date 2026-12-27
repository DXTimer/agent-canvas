/** Explicit, names-only migration of the reviewed project inventory. Never deploys. */
import assert from "node:assert/strict";
import { lstat, readFile, unlink } from "node:fs/promises";
import { resolve, relative } from "node:path";
import { parseEnv } from "node:util";
import { InfisicalHostRuntime } from "../packages/daemon/src/secrets/infisical-host-runtime";
import {
  loadProjectEnvironments,
  ProjectEnvironmentResolver,
} from "../packages/daemon/src/secrets/project-environments";

type Source = {
  id: string;
  environment: string;
  target: string;
  sourceFile: string;
  outputFile: string | null;
  secretPath: string;
  infisicalKeys: string[];
  localOnlyKeys: string[];
  inventoriedKeyCount: number;
};

async function main() {
  const root = resolve(process.argv[2] ?? "");
  const apply = process.argv.includes("--import-and-adopt");
  const retire = process.argv.includes("--retire-production-inputs");
  if (!process.argv[2] || (!apply && retire))
    throw new Error(
      "Supply a project root; --import-and-adopt imports selected keys; optional --retire-production-inputs removes only verified process-only production sources.",
    );
  const spec = await loadProjectEnvironments(root);
  const map = JSON.parse(
    await readFile(resolve(root, "scripts/infisical-migration-map.json"), "utf8"),
  ) as { version: number; sources: Source[] };
  assert.equal(map.version, 1);
  const inputs = new Map<
    string,
    { source: Source; path: string; content: string; values: Record<string, string | undefined> }
  >();
  for (const source of map.sources) {
    const path = resolve(root, source.sourceFile);
    assert(
      !relative(root, path).startsWith("..") && path !== root,
      "Migration input must be inside the checkout.",
    );
    const stat = await lstat(path);
    assert(
      stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid?.(),
      "Migration input must be an owned regular file.",
    );
    const content = await readFile(path, "utf8");
    const values = parseEnv(content);
    const target = spec.environments[source.environment]?.targets[source.target];
    assert(target, `Missing migration target: ${source.id}`);
    assert.equal(
      Object.keys(values).length,
      source.inventoriedKeyCount,
      `Source inventory changed: ${source.sourceFile}`,
    );
    assert.deepEqual(
      [...source.infisicalKeys, ...source.localOnlyKeys].sort(),
      Object.keys(values).sort(),
      `Unreviewed source keys: ${source.sourceFile}`,
    );
    assert.deepEqual(
      Object.keys(target.secrets).sort(),
      [...source.infisicalKeys].sort(),
      `Selected references differ: ${source.id}`,
    );
    for (const key of source.infisicalKeys) {
      assert(!key.startsWith("INFISICAL_"), "Bootstrap credentials are never application secrets.");
      assert.equal(target.secrets[key].key, key);
      assert.equal(target.secrets[key].path, source.secretPath);
    }
    assert.equal(target.file ?? null, source.outputFile);
    if (retire && spec.environments[source.environment].purpose === "production")
      assert(
        source.outputFile === null && !source.localOnlyKeys.length,
        "Cannot retire an output or local-only source.",
      );
    inputs.set(source.id, { source, path, content, values });
    console.log(
      JSON.stringify({
        stage: "inventory",
        source: source.sourceFile,
        selectedKeys: source.infisicalKeys,
        retainedKeys: source.localOnlyKeys,
      }),
    );
  }
  if (!apply) return;
  const runtime = new InfisicalHostRuntime();
  const resolver = new ProjectEnvironmentResolver(runtime);
  for (const { source, content, path } of inputs.values()) {
    assert.equal(
      (await readFile(path, "utf8")) === content,
      true,
      "Source changed after inventory; retry after review.",
    );
    if (!source.infisicalKeys.length) continue;
    const { key: _key, ...scope } =
      spec.environments[source.environment].targets[source.target].secrets[source.infisicalKeys[0]];
    let folderPath = "/";
    for (const name of scope.path.split("/").filter(Boolean)) {
      const query = new URLSearchParams({
        workspaceId: scope.projectId,
        environment: scope.environment,
        path: folderPath,
      });
      const result = await runtime.request<{ folders: Array<{ name: string }> }>(
        scope.connection,
        "GET",
        `/api/v1/folders?${query}`,
        undefined,
        { operator: true },
      );
      if (!result.folders.some((folder) => folder.name === name))
        await runtime.request(
          scope.connection,
          "POST",
          "/api/v1/folders",
          { workspaceId: scope.projectId, environment: scope.environment, path: folderPath, name },
          { operator: true },
        );
      folderPath = `${folderPath === "/" ? "" : folderPath}/${name}`;
    }
    await resolver.importKeys(
      root,
      { file: source.sourceFile, keys: source.infisicalKeys, destination: scope },
      true,
    );
    console.log(
      JSON.stringify({
        stage: "imported-and-cloud-verified",
        source: source.sourceFile,
        count: source.infisicalKeys.length,
      }),
    );
  }
  // Verify all targets with the least-privileged runtime identity before replacing
  // any source, including process-only production values (always a cloud fetch).
  for (const environment of new Set(map.sources.map((source) => source.environment))) {
    const results = await resolver.resolve(root, environment, undefined, true);
    for (const { source, values } of inputs.values()) {
      if (source.environment !== environment) continue;
      for (const key of source.infisicalKeys)
        assert.equal(
          results[source.target].sourceValues[key] === values[key],
          true,
          `Runtime verification failed: ${source.id}/${key}`,
        );
    }
    console.log(JSON.stringify({ stage: "runtime-verified", environment }));
  }
  for (const input of inputs.values())
    assert.equal(
      (await readFile(input.path, "utf8")) === input.content,
      true,
      "Source changed during import; no adoption performed.",
    );
  for (const environment of new Set(
    map.sources.filter((source) => source.outputFile).map((source) => source.environment),
  )) {
    console.log(
      JSON.stringify({
        stage: "adopted",
        ...(await resolver.render(root, environment, undefined, true)),
      }),
    );
  }
  if (retire) {
    for (const { source, path, content } of inputs.values()) {
      if (spec.environments[source.environment].purpose !== "production") continue;
      assert.equal(
        (await readFile(path, "utf8")) === content,
        true,
        "Production source changed; it was not removed.",
      );
      // Re-verify immediately before deleting this exact superseded file.
      const resolved = (await resolver.resolve(root, source.environment, source.target, true))[
        source.target
      ];
      const original = parseEnv(content);
      for (const key of source.infisicalKeys)
        assert.equal(
          resolved.sourceValues[key] === original[key],
          true,
          `Final production verification failed: ${key}`,
        );
      await unlink(path);
      console.log(
        JSON.stringify({
          stage: "retired-verified-production-input",
          source: source.sourceFile,
          retainedIn: "Infisical production project",
        }),
      );
    }
  }
}

try {
  await main();
} catch (error) {
  console.error(
    error instanceof SyntaxError
      ? "Invalid migration metadata."
      : error instanceof Error
        ? error.message
        : "Migration failed.",
  );
  process.exitCode = 1;
}
