import { existsSync, mkdtempSync, readFileSync, writeFileSync, readdirSync, cpSync } from "node:fs";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { verifyDesktopAppcast } from "./desktop-appcast.mjs";
import { validateDesktopAcceptance, internalReleaseNotes } from "./desktop-acceptance-policy.mjs";
const internal = process.argv.includes("--internal");
if (process.argv.includes("--dry-run") && process.argv.includes("--create-repository"))
  throw new Error(
    "A dry run cannot create a repository. Create the private repository separately, then verify publication.",
  );
if (process.argv.includes("--dry-run") && !internal)
  throw new Error("Dry runs are currently supported only for internal publication.");
const root = resolve(import.meta.dir, "..");
const version = JSON.parse(
  readFileSync(join(root, "packages/desktop/package.json"), "utf8"),
).version;
const artifacts = join(root, "packages/desktop/release", version);
const verification = JSON.parse(
  readFileSync(join(artifacts, "artifact-verification.json"), "utf8"),
);
const acceptanceFile = process.env.AGENT_CANVAS_ACCEPTANCE_EVIDENCE;
if (!acceptanceFile || !existsSync(acceptanceFile))
  throw new Error(
    "Set AGENT_CANVAS_ACCEPTANCE_EVIDENCE to the completed live acceptance JSON. Publication is blocked without it.",
  );
const acceptance = JSON.parse(readFileSync(acceptanceFile, "utf8"));
validateDesktopAcceptance(acceptance, verification, { internal });
if (
  verification.version !== version ||
  ["codeSignature", "notarization", "stapling", "gatekeeper", "sparkleAppcast"].some(
    (gate) => verification[gate] !== "passed",
  ) ||
  createHash("sha256").update(readFileSync(verification.dmg)).digest("hex") !== verification.sha256
)
  throw new Error("The verified artifact changed.");
const appcast = verifyDesktopAppcast({
  appcastPath: join(artifacts, "feed/appcast.xml"),
  dmgPath: verification.dmg,
  version,
  publicKey: verification.sparklePublicKey,
});
if (appcast.appcastSha256 !== verification.appcastSha256)
  throw new Error("The verified appcast changed. Verify it again before publication.");
const repository = "DXTimer/agent-canvas-releases";
const githubEnv = { ...process.env };
if (process.env.AGENT_CANVAS_GITHUB_USER) {
  const token = Bun.spawn(["gh", "auth", "token", "--user", process.env.AGENT_CANVAS_GITHUB_USER], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const value = (await new Response(token.stdout).text()).trim();
  if ((await token.exited) || !value)
    throw new Error("The selected GitHub account is not authenticated.");
  githubEnv.GH_TOKEN = value;
}
if (process.argv.includes("--create-repository"))
  await run([
    "gh",
    "repo",
    "create",
    repository,
    internal ? "--private" : "--public",
    "--add-readme",
    "--description",
    internal
      ? "Private Agent Canvas team preview downloads"
      : "Signed Agent Canvas desktop downloads and update feed",
  ]);
const state = JSON.parse(
  await run(["gh", "repo", "view", repository, "--json", "visibility,nameWithOwner"], true),
);
if (state.visibility !== (internal ? "PRIVATE" : "PUBLIC") || state.nameWithOwner !== repository)
  throw new Error(
    `The release repository must be the dedicated ${internal ? "private team" : "public downloads"} repository.`,
  );
if (internal) {
  const tag = `v${version}-internal`;
  const check = Bun.spawn(["gh", "api", `repos/${repository}/releases/tags/${tag}`], {
    env: githubEnv,
    stdout: "ignore",
    stderr: "ignore",
  });
  if ((await check.exited) === 0)
    throw new Error("This internal version already exists. Published binaries are never replaced.");
  const handoff = join(root, "packages/desktop/TEAM-TESTING.md");
  if (!existsSync(handoff)) throw new Error("The team installation and testing guide is missing.");
  const notes = join(artifacts, "INTERNAL-RELEASE-NOTES.md");
  writeFileSync(notes, internalReleaseNotes(acceptance));
  const evidence = join(artifacts, "internal-acceptance.json");
  if (resolve(acceptanceFile) !== resolve(evidence)) cpSync(acceptanceFile, evidence);
  if (process.argv.includes("--dry-run")) {
    console.log(
      `Verified private team prerelease ${repository} ${tag}. No release or feed was published.`,
    );
    process.exit(0);
  }
  await run([
    "gh",
    "release",
    "create",
    tag,
    verification.dmg,
    join(artifacts, "SHA256SUMS"),
    evidence,
    handoff,
    "--repo",
    repository,
    "--prerelease",
    "--latest=false",
    "--title",
    `Agent Canvas ${version} — internal team preview`,
    "--notes-file",
    notes,
  ]);
  console.log(
    `Published private team prerelease ${repository} ${tag}. No public feed or Pages site was changed.`,
  );
  process.exit(0);
}
const existingRelease = await run(
  ["gh", "release", "list", "--repo", repository, "--json", "tagName"],
  true,
);
const alreadyPublished = JSON.parse(existingRelease).some(
  (release) => release.tagName === `v${version}`,
);
if (alreadyPublished) {
  if (!process.argv.includes("--resume-feed"))
    throw new Error(
      "This version already exists. Use --resume-feed to repair feed publication, or increment the version. Published binaries are never replaced.",
    );
  const release = JSON.parse(
    await run(["gh", "api", `repos/${repository}/releases/tags/v${version}`], true),
  );
  const asset = release.assets?.find((asset) => asset.name === verification.dmg.split("/").at(-1));
  if (asset?.digest !== `sha256:${verification.sha256}`)
    throw new Error(
      "The published binary does not match the verified artifact. Feed repair stopped.",
    );
} else
  await run([
    "gh",
    "release",
    "create",
    `v${version}`,
    verification.dmg,
    join(artifacts, "SHA256SUMS"),
    "--repo",
    repository,
    "--title",
    `Agent Canvas ${version}`,
    "--notes",
    "Signed and notarized Apple Silicon macOS 26 release.",
  ]);
// An isolated public checkout contains only appcast and release notes, never the source tree.
const site = mkdtempSync(join(tmpdir(), "agent-canvas-public-feed-"));
await run(["gh", "repo", "clone", repository, site]);
const branches = await run(["git", "branch", "--remote", "--list", "origin/gh-pages"], true, site);
await run(
  branches.trim()
    ? ["git", "checkout", "-b", "gh-pages", "origin/gh-pages"]
    : ["git", "checkout", "--orphan", "gh-pages"],
  false,
  site,
);
const oldFeed = existsSync(join(site, "appcast.xml"))
  ? readFileSync(join(site, "appcast.xml"), "utf8")
  : "";
for (const name of readdirSync(join(artifacts, "feed")))
  if (name.endsWith(".xml") || name.endsWith(".html"))
    cpSync(join(artifacts, "feed", name), join(site, name));
if (oldFeed) {
  const current = readFileSync(join(site, "appcast.xml"), "utf8");
  const items = (oldFeed.match(/<item\b[^>]*>[\s\S]*?<\/item>/g) ?? []).filter(
    (item) => !item.includes(`<sparkle:version>${version}</sparkle:version>`),
  );
  writeFileSync(
    join(site, "appcast.xml"),
    current.replace("</channel>", `${items.join("\n")}\n</channel>`),
  );
}
writeFileSync(join(site, ".nojekyll"), "");
await run(["git", "add", "appcast.xml", ".nojekyll", "*.html"], false, site);
await run(["git", "commit", "-m", `Publish Agent Canvas ${version} update feed`], false, site);
await run(["git", "push", "origin", "HEAD:gh-pages"], false, site);
const pages = Bun.spawn(["gh", "api", `repos/${repository}/pages`], {
  env: githubEnv,
  stdout: "ignore",
  stderr: "ignore",
});
await run([
  "gh",
  "api",
  `repos/${repository}/pages`,
  "--method",
  (await pages.exited) === 0 ? "PUT" : "POST",
  "-f",
  "source[branch]=gh-pages",
  "-f",
  "source[path]=/",
]);
console.log(
  `Published ${repository} v${version}. GitHub Pages serves the update feed from gh-pages.`,
);
async function run(command, capture = false, cwd = root) {
  const child = Bun.spawn(command, {
    cwd,
    env: githubEnv,
    stdout: capture ? "pipe" : "inherit",
    stderr: "inherit",
  });
  const value = capture ? await new Response(child.stdout).text() : "";
  if (await child.exited) throw new Error(`${command[0]} failed`);
  return value;
}
