import { createHash, createPublicKey, verify } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename } from "node:path";

export const desktopReleaseRepository = "DXTimer/agent-canvas-releases";
export const desktopReleaseNotesURL = "https://dxtimer.github.io/agent-canvas-releases/";
const sparkleNamespace = "http://www.andymatuschak.org/xml-namespaces/sparkle";

// Use the public key embedded in the signed app. Verification never accesses
// the Keychain or needs the private signing key.
export function verifyDesktopAppcast({ appcastPath, dmgPath, version, publicKey }) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid desktop release version.");
  const xml = readFileSync(appcastPath, "utf8");
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error("Appcasts cannot declare entities.");
  function xpath(expression) {
    return execFileSync("/usr/bin/xmllint", ["--nonet", "--xpath", expression, "-"], {
      input: xml,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
  }
  const element = (name) => `*[local-name()='${name}' and namespace-uri()='${sparkleNamespace}']`;
  const item = `/rss/channel/item[${element("version")}='${version}']`;
  if (xpath(`count(${item})`) !== "1" || xpath(`count(${item}/enclosure)`) !== "1")
    throw new Error("The appcast must contain exactly one matching full update.");
  const value = (path) => xpath(`string(${item}/${path})`);
  const filename = basename(dmgPath);
  const downloadURL = `https://github.com/${desktopReleaseRepository}/releases/download/v${version}/${filename}`;
  if (value("enclosure/@url") !== downloadURL)
    throw new Error("The appcast download URL does not match the release artifact.");
  if (
    value(element("releaseNotesLink")) !==
    `${desktopReleaseNotesURL}${filename.replace(/\.dmg$/, ".html")}`
  )
    throw new Error("The appcast release notes must use the public Pages URL.");
  if (value(element("shortVersionString")) !== version)
    throw new Error("The appcast display version does not match the release.");
  if (
    !["26.0", "26.0.0"].includes(value(element("minimumSystemVersion"))) ||
    value(element("hardwareRequirements")) !== "arm64"
  )
    throw new Error("The appcast must target Apple Silicon and macOS 26.");
  const bytes = readFileSync(dmgPath);
  if (value("enclosure/@length") !== String(bytes.length))
    throw new Error("The appcast size does not match the final DMG.");
  const signature = value(`enclosure/@${element("edSignature")}`);
  if (!/^[A-Za-z0-9+/]{43}=$/.test(publicKey) || !/^[A-Za-z0-9+/]{86}==$/.test(signature))
    throw new Error("The appcast signing key or signature is invalid.");
  const key = createPublicKey({
    key: Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"),
      Buffer.from(publicKey, "base64"),
    ]),
    format: "der",
    type: "spki",
  });
  if (!verify(null, bytes, key, Buffer.from(signature, "base64")))
    throw new Error("The appcast signature does not authenticate the final DMG.");
  return {
    publicKey,
    appcastSha256: createHash("sha256").update(xml).digest("hex"),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}
