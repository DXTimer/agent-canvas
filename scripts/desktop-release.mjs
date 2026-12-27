import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  cpSync,
  symlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import {
  desktopReleaseNotesURL,
  desktopReleaseRepository,
  verifyDesktopAppcast,
} from "./desktop-appcast.mjs";

const root = resolve(import.meta.dir, "..");
const desktop = join(root, "packages/desktop");
const version = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8")).version;
const app = join(desktop, "src-tauri/target/release/bundle/macos/Agent Canvas.app");
const output = join(desktop, "release", version);
const identity = process.env.AGENT_CANVAS_SIGNING_IDENTITY;
const profile = process.env.AGENT_CANVAS_NOTARY_PROFILE || "notarytool-profile";
const repository = desktopReleaseRepository;
const sparkle = join(
  root,
  "macos/AgentCanvasHost/.build/desktop/SourcePackages/artifacts/sparkle/Sparkle/bin",
);
if (!identity || !existsSync(app))
  throw new Error("Build the signed desktop app first and set AGENT_CANVAS_SIGNING_IDENTITY.");
mkdirSync(output, { recursive: true });
await run(["codesign", "--verify", "--deep", "--strict", app]);
const plist = join(app, "Contents/Info.plist");
const bundleVersion = (
  await run(["plutil", "-extract", "CFBundleShortVersionString", "raw", plist], true)
).trim();
const buildVersion = (
  await run(["plutil", "-extract", "CFBundleVersion", "raw", plist], true)
).trim();
if (bundleVersion !== version || buildVersion !== version)
  throw new Error("The built app version does not match the release. Rebuild before notarizing.");
const publicKey = (await run(["plutil", "-extract", "SUPublicEDKey", "raw", plist], true)).trim();
if (!/^[A-Za-z0-9+/]{43}=$/.test(publicKey))
  throw new Error("The app has no valid Sparkle public key.");
const zip = join(output, `Agent-Canvas-${version}-notarization.zip`);
await run(["ditto", "-c", "-k", "--sequesterRsrc", "--keepParent", app, zip]);
await notarize(zip, "application");
await run(["xcrun", "stapler", "staple", app]);
await run(["xcrun", "stapler", "validate", app]);
await run(["spctl", "--assess", "--type", "execute", "--verbose=2", app]);
// Keep the /Applications symlink outside the repository so build/test file
// discovery cannot accidentally traverse the user's installed applications.
const staging = mkdtempSync(join(tmpdir(), "agent-canvas-dmg-"));
await run(["ditto", app, join(staging, "Agent Canvas.app")]);
symlinkSync("/Applications", join(staging, "Applications"));
const dmg = join(output, `Agent-Canvas-${version}-macos-arm64.dmg`);
await run([
  "hdiutil",
  "create",
  "-ov",
  "-volname",
  "Agent Canvas",
  "-srcfolder",
  staging,
  "-format",
  "UDZO",
  dmg,
]);
await run(["codesign", "--force", "--timestamp", "--sign", identity, dmg]);
await notarize(dmg, "disk-image");
await run(["xcrun", "stapler", "staple", dmg]);
await run(["xcrun", "stapler", "validate", dmg]);
await run(["codesign", "--verify", "--strict", dmg]);
await run([
  "spctl",
  "--assess",
  "--type",
  "open",
  "--context",
  "context:primary-signature",
  "--verbose=2",
  dmg,
]);
// Record the actual notarized artifact before asking Keychain for the Sparkle
// key. A cancelled or unattended signing prompt must not leave stale evidence
// for a different DMG from an earlier candidate of the same version.
const digest = createHash("sha256").update(readFileSync(dmg)).digest("hex");
writeFileSync(join(output, "SHA256SUMS"), `${digest}  ${dmg.split("/").at(-1)}\n`);
const verification = {
  version,
  dmg,
  sha256: digest,
  codeSignature: "passed",
  notarization: "passed",
  stapling: "passed",
  gatekeeper: "passed",
  sparkleAppcast: "pending",
  verifiedAt: new Date().toISOString(),
};
writeFileSync(join(output, "artifact-verification.json"), JSON.stringify(verification, null, 2));
rmSync(staging, { recursive: true, force: true });
const feed = join(output, "feed");
mkdirSync(feed, { recursive: true });
cpSync(dmg, join(feed, dmg.split("/").at(-1)));
// Release notes are deliberately explicit and contain no source or internal paths.
const notes = join(desktop, "release-notes", `${version}.html`);
writeFileSync(
  join(feed, `Agent-Canvas-${version}-macos-arm64.html`),
  existsSync(notes)
    ? readFileSync(notes, "utf8")
    : `<html><body><h1>Agent Canvas ${version}</h1><p>A shared project and session workspace for Apple Silicon Macs.</p></body></html>`,
);
await run([
  join(sparkle, "generate_appcast"),
  "--account",
  "com.simplyq.agentcanvas",
  "--download-url-prefix",
  `https://github.com/${repository}/releases/download/v${version}/`,
  "--release-notes-url-prefix",
  desktopReleaseNotesURL,
  feed,
]);
const appcast = verifyDesktopAppcast({
  appcastPath: join(feed, "appcast.xml"),
  dmgPath: dmg,
  version,
  publicKey,
});
Object.assign(verification, { sparklePublicKey: publicKey, appcastSha256: appcast.appcastSha256 });
verification.sparkleAppcast = "passed";
writeFileSync(join(output, "artifact-verification.json"), JSON.stringify(verification, null, 2));
console.log(
  `Verified release artifacts: ${output}\nPublication is a separate, acceptance-gated command.`,
);

async function notarize(path, label) {
  const result = await run(
    [
      "xcrun",
      "notarytool",
      "submit",
      path,
      "--keychain-profile",
      profile,
      "--wait",
      "--output-format",
      "json",
    ],
    true,
  );
  const receipt = JSON.parse(result);
  writeFileSync(join(output, `${label}-notarization.json`), JSON.stringify(receipt, null, 2));
  if (receipt.status !== "Accepted")
    throw new Error(`Notarization rejected ${label}. See the saved receipt.`);
}
async function run(command, capture = false) {
  const child = Bun.spawn(command, {
    cwd: root,
    stdout: capture ? "pipe" : "inherit",
    stderr: "inherit",
  });
  const text = capture ? await new Response(child.stdout).text() : "";
  if (await child.exited) throw new Error(`${command[0]} failed`);
  return text;
}
