import { expect, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  rmSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { prepareCodexHome, linkCodexSessionState } from "./codex-home-layout";

test("shadow homes share continuation state and keep account auth and model caches private", () => {
  const root = mkdtempSync(join(tmpdir(), "canvas-codex-home-")),
    shared = join(root, "shared"),
    shadow = join(root, "shadow"),
    overlay = join(root, "overlay");
  for (const path of [shared, shadow, overlay]) mkdirSync(path);
  writeFileSync(join(shared, "auth.json"), "shared-account");
  writeFileSync(join(shadow, "auth.json"), "shadow-account");
  writeFileSync(join(shared, "config.toml"), "model = 'example'\n");
  symlinkSync(join(shared, "models_cache.json"), join(shadow, "models_cache.json"));
  try {
    const one = prepareCodexHome({ homePath: shared }),
      two = prepareCodexHome({ homePath: shared, shadowHomePath: shadow });
    expect(two.continuationKey).toBe(one.continuationKey);
    expect(readFileSync(join(shadow, "auth.json"), "utf8")).toBe("shadow-account");
    expect(readlinkSync(join(shadow, "sessions"))).toBe(join(two.sharedHomePath, "sessions"));
    expect(existsSync(join(shadow, "models_cache.json"))).toBe(false);
    linkCodexSessionState(overlay, two.effectiveHomePath);
    writeFileSync(join(overlay, "sessions", "thread.jsonl"), "native history");
    rmSync(overlay, { recursive: true });
    expect(readFileSync(join(shared, "sessions", "thread.jsonl"), "utf8")).toBe("native history");
    rmSync(join(shadow, "auth.json"));
    symlinkSync(join(shared, "auth.json"), join(shadow, "auth.json"));
    expect(() => prepareCodexHome({ homePath: shared, shadowHomePath: shadow })).toThrow(
      "private file",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("shadow setup refuses copied user data instead of replacing it", () => {
  const root = mkdtempSync(join(tmpdir(), "canvas-codex-conflict-")),
    shared = join(root, "shared"),
    shadow = join(root, "shadow");
  mkdirSync(shared);
  mkdirSync(shadow);
  mkdirSync(join(shadow, "sessions"));
  writeFileSync(join(shadow, "sessions", "keep"), "keep");
  try {
    expect(() => prepareCodexHome({ homePath: shared, shadowHomePath: shadow })).toThrow(
      "conflicting sessions",
    );
    expect(readFileSync(join(shadow, "sessions", "keep"), "utf8")).toBe("keep");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("native SQLite storage uses shared home for fresh accounts and preserves explicit existing stores", () => {
  const root = mkdtempSync(join(tmpdir(), "canvas-codex-sqlite-"));
  const shared = join(root, "shared"),
    shadow = join(root, "shadow"),
    custom = join(root, "existing-db");
  for (const path of [shared, shadow, custom]) mkdirSync(path);
  try {
    const ambient = {
      CODEX_HOME: join(root, "ambient"),
      CODEX_SQLITE_HOME: join(root, "desktop-db"),
    };
    const plain = prepareCodexHome({ homePath: shared }, ambient);
    const account = prepareCodexHome({ homePath: shared, shadowHomePath: shadow }, ambient);
    expect(plain.sqliteHomePath).toBe(plain.sharedHomePath);
    expect(plain.continuationKey).toBe(`codex:home:${plain.sharedHomePath}`);
    expect(account.sqliteHomePath).toBe(plain.sqliteHomePath);
    expect(account.continuationKey).toBe(plain.continuationKey);
    writeFileSync(join(shared, "thread_history_1.sqlite"), "existing-native-database");
    expect(prepareCodexHome({ homePath: shared }, ambient).sqliteHomePath).toBe(
      plain.sqliteHomePath,
    );
    expect(readFileSync(join(shared, "thread_history_1.sqlite"), "utf8")).toBe(
      "existing-native-database",
    );
    writeFileSync(join(shared, "config.toml"), `sqlite_home = ${JSON.stringify(custom)}\n`);
    const configured = prepareCodexHome({ homePath: shared }, ambient);
    expect(configured.sqliteHomePath).not.toBe(plain.sqliteHomePath);
    writeFileSync(join(shared, "config.toml"), "sqlite_home = 'nested'\n");
    expect(prepareCodexHome({ homePath: shared }, ambient).sqliteHomePath).toBe(
      join(plain.sharedHomePath, "nested"),
    );
    expect(() =>
      prepareCodexHome({ homePath: shared, env: { CODEX_SQLITE_HOME: "relative" } }, ambient),
    ).toThrow("must be absolute");
    const explicit = prepareCodexHome(
      { homePath: shared, env: { CODEX_SQLITE_HOME: shared } },
      ambient,
    );
    expect(explicit.sqliteHomePath).toBe(plain.sqliteHomePath);
    expect(configured.continuationKey).not.toBe(explicit.continuationKey);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("relative shared SQLite configuration stays stable across fresh shadow preparation and retains an existing shadow store", () => {
  const root = mkdtempSync(join(tmpdir(), "canvas-relative-shadow-")),
    shared = join(root, "shared"),
    shadow = join(root, "shadow");
  mkdirSync(shared);
  mkdirSync(shadow);
  writeFileSync(join(shared, "config.toml"), "sqlite_home = 'nested'\n");
  try {
    const first = prepareCodexHome({ homePath: shared, shadowHomePath: shadow });
    const second = prepareCodexHome({ homePath: shared, shadowHomePath: shadow });
    expect(first.sqliteHomePath).toBe(join(first.sharedHomePath, "nested"));
    expect(second.sqliteHomePath).toBe(first.sqliteHomePath);
    expect(second.continuationKey).toBe(first.continuationKey);
    mkdirSync(join(shared, "nested"));
    mkdirSync(join(shadow, "nested"));
    writeFileSync(join(shadow, "nested", "thread_history_1.sqlite"), "legacy-shadow-history");
    const legacy = prepareCodexHome({ homePath: shared, shadowHomePath: shadow });
    expect(legacy.sqliteHomePath).toBe(join(legacy.effectiveHomePath, "nested"));
    expect(legacy.continuationKey).not.toBe(first.continuationKey);
    expect(readFileSync(join(shadow, "nested", "thread_history_1.sqlite"), "utf8")).toBe(
      "legacy-shadow-history",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("new native home and SQLite store under a symlinked ancestor retain canonical identity after creation", () => {
  const root = mkdtempSync(join(tmpdir(), "canvas-home-ancestor-")),
    real = join(root, "real"),
    alias = join(root, "alias"),
    shadow = join(root, "shadow");
  mkdirSync(real);
  symlinkSync(real, alias);
  try {
    const config = {
      homePath: join(alias, "fresh"),
      shadowHomePath: shadow,
      env: { CODEX_SQLITE_HOME: join(alias, "db", "nested") },
    };
    const first = prepareCodexHome(config);
    mkdirSync(first.sqliteHomePath, { recursive: true });
    const second = prepareCodexHome(config);
    expect(first.sharedHomePath).toBe(second.sharedHomePath);
    expect(first.sqliteHomePath).toBe(second.sqliteHomePath);
    expect(first.continuationKey).toBe(second.continuationKey);
    expect(first.sharedHomePath).not.toContain("/alias/");
    expect(first.sqliteHomePath).not.toContain("/alias/");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
