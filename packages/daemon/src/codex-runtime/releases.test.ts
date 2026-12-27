import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { installCodexRelease, verifyCodexManifest, codexTarget } from "./releases";
import { runFile } from "./probe";
import type { CodexRuntimeManifest } from "@agent-canvas/shared";

const release = (): CodexRuntimeManifest["releases"][number] => ({
  version: "0.160.0",
  target: codexTarget(),
  url: `https://github.com/openai/codex/releases/download/rust-v0.160.0/codex-package-${codexTarget()}.tar.gz`,
  sha256: "a".repeat(64),
  executableSha256: "c".repeat(64),
  acceptanceSha256: "b".repeat(64),
  executable: "bin/codex",
});
test("recommendations require the correct signature, adapter and official exact artifact", () => {
  const key = generateKeyPairSync("ed25519");
  const publicKey = key.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const signed = (adapter = 1, url = release().url) => {
    const payload = Buffer.from(
      JSON.stringify({
        schema: 1,
        adapter,
        publishedAt: new Date().toISOString(),
        releases: [{ ...release(), url }],
      }),
    );
    return {
      payload: payload.toString("base64"),
      signature: sign(null, payload, key.privateKey).toString("base64"),
    };
  };
  expect(verifyCodexManifest(signed(), publicKey).releases[0]?.version).toBe("0.160.0");
  expect(() => verifyCodexManifest(signed(2), publicKey)).toThrow("Unsupported");
  expect(() => verifyCodexManifest(signed(1, "https://example.test/codex"), publicKey)).toThrow(
    "artifact",
  );
  const tampered = signed();
  tampered.payload = Buffer.from("altered").toString("base64");
  expect(() => verifyCodexManifest(tampered, publicKey)).toThrow("signature");
  expect(() => codexTarget("win32", "x64")).toThrow();
  expect(codexTarget("linux", "arm64")).toBe("aarch64-unknown-linux-musl");
});
test("integrity failure, interrupted stream and cancellation never select partial files", async () => {
  const root = await mkdtemp(join(tmpdir(), "canvas-install-failure-"));
  try {
    const dependencies = { download: async () => new Response("corrupt") };
    await expect(
      installCodexRelease(root, release(), new AbortController().signal, () => {}, dependencies),
    ).rejects.toThrow("integrity");
    expect(await readdir(root)).toEqual(["releases"]);
    const interrupted = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("offline"));
      },
    });
    await expect(
      installCodexRelease(root, release(), new AbortController().signal, () => {}, {
        download: async () => new Response(interrupted),
      }),
    ).rejects.toThrow();
    const controller = new AbortController();
    const downloading = installCodexRelease(root, release(), controller.signal, () => {}, {
      download: async () => new Response(new ReadableStream<Uint8Array>()),
    });
    setTimeout(() => controller.abort(), 20);
    await expect(downloading).rejects.toThrow();
    expect(await readdir(root)).toEqual(["releases"]);
    expect(await readdir(join(root, "releases"))).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("staging validates version before atomic installation and never replaces immutable receipts", async () => {
  const root = await mkdtemp(join(tmpdir(), "canvas-install-stage-"));
  try {
    const fixture = join(root, "fixture"),
      directory = join(root, "managed");
    await mkdir(join(fixture, "bin"), { recursive: true });
    await mkdir(directory);
    await writeFile(join(fixture, "bin/codex"), "unit fixture only");
    const archive = join(root, "archive.tar.gz");
    await runFile("tar", ["-czf", archive, "-C", fixture, "bin"]);
    const bytes = await readFile(archive);
    const promoted = { ...release(), sha256: createHash("sha256").update(bytes).digest("hex") };
    const probe = async (path: string) => ({
      id: "unit",
      source: "managed" as const,
      executable: path,
      version: "0.160.0",
      usable: true,
      fingerprint: "c".repeat(64),
      generation: "unit",
    });
    const dependencies = { download: async () => new Response(bytes), probe };
    const installed = await installCodexRelease(
      directory,
      promoted,
      new AbortController().signal,
      () => {},
      dependencies,
    );
    expect(installed.executable).toContain("releases/0.160.0-");
    expect(await readFile(installed.executable, "utf8")).toBe("unit fixture only");
    await expect(
      installCodexRelease(
        directory,
        { ...promoted, executableSha256: "d".repeat(64) },
        new AbortController().signal,
        () => {},
        dependencies,
      ),
    ).rejects.toThrow("validation");
    expect((await readdir(directory)).some((item) => item.startsWith(".staging"))).toBe(false);
    await expect(
      installCodexRelease(
        directory,
        { ...promoted, sha256: "c".repeat(64) },
        new AbortController().signal,
        () => {},
        dependencies,
      ),
    ).rejects.toThrow("receipt");
    expect(await readFile(installed.executable, "utf8")).toBe("unit fixture only");
    await expect(
      installCodexRelease(
        directory,
        { ...promoted, version: "0.161.0" },
        new AbortController().signal,
        () => {},
        dependencies,
      ),
    ).rejects.toThrow("compatibility");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
