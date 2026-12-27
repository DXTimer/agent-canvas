import { copyFileSync, chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr}`);
  return result.stdout;
}

/** Give cargo run the same macOS identity as the packaged desktop app. */
export function prepareDesktopDevBundle(executable, { identifier, productName } = {}) {
  const source = resolve(executable);
  const desktop = join(root, "packages/desktop/src-tauri");
  const config = JSON.parse(readFileSync(join(desktop, "tauri.conf.json"), "utf8"));
  const name = productName ?? config.productName;
  const bundle = join(dirname(source), "desktop-dev", `${name}.app`);
  const contents = join(bundle, "Contents");
  const destination = join(contents, "MacOS", basename(source));
  mkdirSync(dirname(destination), { recursive: true });
  mkdirSync(join(contents, "Resources"), { recursive: true });
  copyFileSync(source, destination);
  chmodSync(destination, 0o755);
  copyFileSync(join(desktop, "icons/icon.icns"), join(contents, "Resources/icon.icns"));
  const info = {
    ...JSON.parse(
      run("/usr/bin/plutil", ["-convert", "json", "-o", "-", join(desktop, "Info.plist")]),
    ),
    CFBundleExecutable: basename(source),
    CFBundleIdentifier: identifier ?? config.identifier,
    CFBundleName: name,
    CFBundleDisplayName: name,
    CFBundlePackageType: "APPL",
    CFBundleShortVersionString: config.version,
    CFBundleVersion: config.version,
    CFBundleIconFile: "icon.icns",
    LSMinimumSystemVersion: config.bundle.macOS.minimumSystemVersion,
  };
  const plist = join(contents, "Info.plist");
  writeFileSync(plist, JSON.stringify(info));
  run("/usr/bin/plutil", ["-convert", "xml1", plist]);
  run("/usr/bin/codesign", ["--force", "--sign", "-", bundle]);
  return destination;
}

if (import.meta.main) {
  if (process.platform !== "darwin") throw new Error("The desktop bundle runner requires macOS.");
  if (!process.argv[2]) throw new Error("Cargo must provide the desktop executable.");
  console.log(prepareDesktopDevBundle(process.argv[2]));
}
