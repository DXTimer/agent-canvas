import { spawnSync, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
const root = resolve(import.meta.dirname, "../..");
const path = join(import.meta.dirname, "upstream.json");
const manifest = JSON.parse(readFileSync(path, "utf8"));
const ref = process.argv[2];
if (!ref || ref.startsWith("-"))
  throw new Error(
    "Specify the reviewed upstream tag or commit: bun run skills-manager:update <ref>",
  );
const run = (...args) => {
  const r = spawnSync("git", args, { cwd: root, stdio: "inherit" });
  if (r.status !== 0)
    throw new Error(`git ${args[0]} failed. Resolve the reported Git state before continuing.`);
};
if (
  execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], {
    cwd: root,
    encoding: "utf8",
  }).trim()
)
  throw new Error(
    "Commit tracked local changes before the subtree update so conflicts and rollback remain reviewable.",
  );
run("fetch", manifest.repository, ref);
const commit = execFileSync("git", ["rev-parse", "FETCH_HEAD"], {
  cwd: root,
  encoding: "utf8",
}).trim();
run("subtree", "pull", `--prefix=${manifest.prefix}`, manifest.repository, commit, "--squash");
manifest.commit = commit;
manifest.version = JSON.parse(
  readFileSync(join(root, manifest.prefix, "package.json"), "utf8"),
).version;
writeFileSync(path, JSON.stringify(manifest, null, 2) + "\n");
const check = spawnSync(process.execPath, [join(import.meta.dirname, "verify-upstream.mjs")], {
  cwd: root,
  stdio: "inherit",
});
if (check.status !== 0)
  throw new Error(
    "The upstream update requires adapter review. Preserve the imported subtree and resolve compatibility outside it before shipping.",
  );
console.log(
  "Subtree imported. Run skills-manager:verify and build both runtime and UI; review migrations and real provider acceptance before shipping.",
);
