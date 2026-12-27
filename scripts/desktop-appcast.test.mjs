import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyDesktopAppcast } from "./desktop-appcast.mjs";

const directories = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "desktop-appcast-test-"));
  directories.push(directory);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const bytes = Buffer.from("contract-test artifact; not a macOS release");
  const key = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  const signature = sign(null, bytes, privateKey).toString("base64");
  const dmgPath = join(directory, "Agent-Canvas-1.0.1-macos-arm64.dmg");
  const appcastPath = join(directory, "appcast.xml");
  const item = `<item><sparkle:version>1.0.1</sparkle:version><sparkle:shortVersionString>1.0.1</sparkle:shortVersionString>
    <sparkle:minimumSystemVersion>26.0</sparkle:minimumSystemVersion><sparkle:hardwareRequirements>arm64</sparkle:hardwareRequirements>
    <sparkle:releaseNotesLink>https://dxtimer.github.io/agent-canvas-releases/Agent-Canvas-1.0.1-macos-arm64.html</sparkle:releaseNotesLink>
    <enclosure url="https://github.com/DXTimer/agent-canvas-releases/releases/download/v1.0.1/Agent-Canvas-1.0.1-macos-arm64.dmg" length="${bytes.length}" sparkle:edSignature="${signature}" /></item>`;
  const xml = `<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle"><channel>${item}</channel></rss>`;
  writeFileSync(dmgPath, bytes);
  writeFileSync(appcastPath, xml);
  return { args: { appcastPath, dmgPath, version: "1.0.1", publicKey: key }, xml, item, bytes };
}

test("verifies exact artifact bytes using only the public key", () => {
  const { args } = fixture();
  expect(verifyDesktopAppcast(args)).toMatchObject({
    publicKey: args.publicKey,
    sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    appcastSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
});

test("rejects same-length changed artifacts and a different signing key", () => {
  const { args, bytes } = fixture();
  const changed = Buffer.from(bytes);
  changed[0] ^= 1;
  writeFileSync(args.dmgPath, changed);
  expect(() => verifyDesktopAppcast(args)).toThrow("does not authenticate");
  writeFileSync(args.dmgPath, bytes);
  expect(() => verifyDesktopAppcast({ ...args, publicKey: fixture().args.publicKey })).toThrow(
    "does not authenticate",
  );
});

test("rejects duplicate versions and incorrect download, notes, size and platform metadata", () => {
  const { args, xml, item, bytes } = fixture();
  for (const [changed, error] of [
    [xml.replace(item, item + item), "exactly one"],
    [xml.replace("releases/download/v1.0.1", "releases/download/v1.0.0"), "download URL"],
    [
      xml.replace(
        "https://dxtimer.github.io/agent-canvas-releases/",
        "https://github.com/DXTimer/agent-canvas-releases/releases/download/v1.0.1/",
      ),
      "release notes",
    ],
    [xml.replace(`length="${bytes.length}"`, 'length="1"'), "size"],
    [xml.replace("arm64", "x86_64"), "Apple Silicon"],
    [xml.replace("26.0", "13.0"), "macOS 26"],
  ]) {
    writeFileSync(args.appcastPath, changed);
    expect(() => verifyDesktopAppcast(args)).toThrow(error);
  }
});

test("rejects entity declarations before invoking the XML parser", () => {
  const { args, xml } = fixture();
  writeFileSync(
    args.appcastPath,
    `<!DOCTYPE rss [<!ENTITY test SYSTEM "file:///etc/hosts">]>${xml}`,
  );
  expect(() => verifyDesktopAppcast(args)).toThrow("cannot declare entities");
});
