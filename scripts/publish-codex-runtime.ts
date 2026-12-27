import { createHash, createPublicKey, sign } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { CodexRuntimeManifest } from "@agent-canvas/shared";
import {
  CODEX_RUNTIME_PUBLIC_KEY,
  CODEX_RUNTIME_REPOSITORY,
  CODEX_RUNTIME_BRANCH,
  verifyCodexManifest,
} from "../packages/daemon/src/codex-runtime/releases";

const args = process.argv.slice(2);
const keyPath = process.env.AGENT_CANVAS_CODEX_SIGNING_KEY;
if (!keyPath)
  throw new Error(
    "Set AGENT_CANVAS_CODEX_SIGNING_KEY to the release signing key file. Never commit it.",
  );
const evidencePaths = args.flatMap((arg, index) =>
  arg === "--evidence" ? [args[index + 1]!] : [],
);
if (!evidencePaths.length)
  throw new Error(
    "Provide --evidence FILE for each platform that passed real managed Codex acceptance. Add --publish to publish independently of a desktop release, and --private to use repository authentication without creating a public Pages site.",
  );
async function run(command: string[], cwd?: string) {
  const child = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, error, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (status)
    throw new Error(
      `Release command failed: ${command[0]} ${command[1]} (${status}). ${error.slice(0, 500)}`,
    );
  return out;
}
const key = await readFile(keyPath);
if (
  createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64") !==
  CODEX_RUNTIME_PUBLIC_KEY
)
  throw new Error("The signing key does not match the daemon's runtime recommendation trust key.");
const directory = await mkdtemp(join(tmpdir(), "canvas-codex-promotion-"));
try {
  const checkout = join(directory, "site");
  await run(["gh", "repo", "clone", CODEX_RUNTIME_REPOSITORY, checkout]);
  const branch = await run(
    ["git", "branch", "--remote", "--list", `origin/${CODEX_RUNTIME_BRANCH}`],
    checkout,
  );
  if (branch.trim())
    await run(
      ["git", "checkout", "-b", CODEX_RUNTIME_BRANCH, `origin/${CODEX_RUNTIME_BRANCH}`],
      checkout,
    );
  else {
    await run(["git", "checkout", "--orphan", CODEX_RUNTIME_BRANCH], checkout);
    await run(["git", "rm", "-rf", "."], checkout);
  }
  let previous: CodexRuntimeManifest | undefined;
  try {
    previous = verifyCodexManifest(
      JSON.parse(await readFile(join(checkout, "codex-runtime.json"), "utf8")),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const releases = [...(previous?.releases ?? [])];
  await mkdir(join(checkout, "codex-runtime-acceptance"), { recursive: true });
  for (const path of evidencePaths) {
    const bytes = await readFile(path);
    const evidence = JSON.parse(bytes.toString("utf8"));
    const checks = [
      "streamedTurn",
      "commandApproval",
      "busyRefreshBlocked",
      "safeRefresh",
      "nativeResume",
      "nativeIdentityRetained",
      "noDuplicateTurns",
      "stagedInstallation",
      "maestroCoordinator",
      "maestroToolRestrictions",
      "maestroAuthenticatedQuery",
      "maestroNativeIdentityRetained",
      "maestroConversationContextRetained",
    ];
    if (
      evidence.schema !== 1 ||
      evidence.adapter !== 1 ||
      evidence.harness !== "actual-codex-app-server" ||
      evidence.source !== "managed" ||
      checks.some((check) => evidence.checks?.[check] !== true) ||
      !/^\d+\.\d+\.\d+$/.test(evidence.version) ||
      !/^(aarch64|x86_64)-(apple-darwin|unknown-linux-musl)$/.test(evidence.target) ||
      !/^[a-f0-9]{64}$/.test(evidence.archiveSha256) ||
      !/^[a-f0-9]{64}$/.test(evidence.executableSha256) ||
      !Number.isFinite(Date.parse(evidence.passedAt)) ||
      Date.now() - Date.parse(evidence.passedAt) > 7 * 24 * 3600000 ||
      evidence.turnsBefore < 1 ||
      evidence.turnsBefore !== evidence.turnsAfter
    )
      throw new Error(
        "Promotion requires recent, complete real Codex harness acceptance for the exact platform and stable version.",
      );
    const releaseData = JSON.parse(
      await run(["gh", "api", `repos/openai/codex/releases/tags/rust-v${evidence.version}`]),
    );
    const asset = releaseData.assets.find(
      (item: { name: string }) => item.name === `codex-package-${evidence.target}.tar.gz`,
    );
    const url = `https://github.com/openai/codex/releases/download/rust-v${evidence.version}/codex-package-${evidence.target}.tar.gz`;
    if (
      !asset ||
      asset.browser_download_url !== url ||
      asset.digest !== `sha256:${evidence.archiveSha256}` ||
      releaseData.draft ||
      releaseData.prerelease
    )
      throw new Error("Acceptance archive does not match the official stable Codex release.");
    const promoted = {
      version: evidence.version,
      target: evidence.target,
      url,
      sha256: evidence.archiveSha256,
      executableSha256: evidence.executableSha256,
      executable: "bin/codex",
      acceptanceSha256: createHash("sha256").update(bytes).digest("hex"),
    };
    const existing = releases.find(
      (item) => item.target === promoted.target && item.version === promoted.version,
    );
    if (existing && existing.sha256 !== promoted.sha256)
      throw new Error("An immutable promoted artifact cannot be replaced.");
    if (existing) releases.splice(releases.indexOf(existing), 1);
    releases.push(promoted);
    await copyFile(
      path,
      join(checkout, "codex-runtime-acceptance", `${promoted.version}-${promoted.target}.json`),
    );
  }
  const payload = Buffer.from(
    JSON.stringify({
      schema: 1,
      adapter: 1,
      publishedAt: new Date().toISOString(),
      releases,
    } satisfies CodexRuntimeManifest),
  );
  const envelope = {
    payload: payload.toString("base64"),
    signature: sign(null, payload, key).toString("base64"),
  };
  verifyCodexManifest(envelope);
  await writeFile(join(checkout, "codex-runtime.json"), JSON.stringify(envelope, null, 2) + "\n");
  if (args.includes("--output"))
    await writeFile(args[args.indexOf("--output") + 1]!, JSON.stringify(envelope, null, 2) + "\n");
  if (args.includes("--publish")) {
    const repository = JSON.parse(
      await run(["gh", "repo", "view", CODEX_RUNTIME_REPOSITORY, "--json", "visibility"]),
    );
    if (repository.visibility !== "PUBLIC" && !args.includes("--private"))
      throw new Error(
        "The configured release site repository is private. Publication requires a public release repository; this tool will not change repository visibility.",
      );
    await run(["git", "add", "codex-runtime.json", "codex-runtime-acceptance"], checkout);
    await run(["git", "commit", "-m", "Promote verified Codex runtime recommendations"], checkout);
    await run(["git", "push", "origin", `HEAD:${CODEX_RUNTIME_BRANCH}`], checkout);
    if (!args.includes("--private")) {
      const pages = Bun.spawn(["gh", "api", `repos/${CODEX_RUNTIME_REPOSITORY}/pages`], {
        stdout: "ignore",
        stderr: "ignore",
      });
      await run([
        "gh",
        "api",
        `repos/${CODEX_RUNTIME_REPOSITORY}/pages`,
        "--method",
        (await pages.exited) === 0 ? "PUT" : "POST",
        "-f",
        `source[branch]=${CODEX_RUNTIME_BRANCH}`,
        "-f",
        "source[path]=/",
      ]);
    }
  }
  console.log(
    JSON.stringify({
      published: args.includes("--publish"),
      recommendations: releases.map((item) => ({ version: item.version, target: item.target })),
    }),
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}
