import { randomBytes } from "node:crypto";

const docker = Bun.which("docker");
if (!docker) throw new Error("Linux Secret Service acceptance requires Docker.");

const tag = `agent-canvas-linux-secret-service-acceptance:${randomBytes(6).toString("hex")}`;
const expectedPackages = ["dbus-daemon", "gnome-keyring", "libsecret-tools"];
try {
  await run(
    [docker, "build", "--file", "scripts/linux-secret-service.Dockerfile", "--tag", tag, "."],
    true,
  );
  const output = await run([docker, "run", "--rm", tag], true);
  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const evidenceLine = lines.find((line) => line.startsWith("{"));
  const metadataLine = lines.find((line) => line.startsWith("LINUX_SECRET_SERVICE_METADATA "));
  if (!evidenceLine || !metadataLine) {
    throw new Error(`Linux Secret Service evidence was incomplete: ${output.trim()}`);
  }
  const evidence = JSON.parse(evidenceLine);
  const metadata = Object.fromEntries(
    metadataLine
      .slice("LINUX_SECRET_SERVICE_METADATA ".length)
      .split(" ")
      .map((part) => {
        const separator = part.indexOf("=");
        return [part.slice(0, separator), part.slice(separator + 1)];
      }),
  );
  const packageNames = new Set(
    (metadata.packages ?? "")
      .split(",")
      .map((entry) => entry.slice(0, entry.indexOf("=")))
      .filter(Boolean),
  );
  if (
    evidence.verified !== true ||
    evidence.deleted !== true ||
    evidence.backend !== "linux_secret_service" ||
    evidence.hostBound !== true ||
    evidence.portable !== false ||
    !expectedPackages.every((packageName) => packageNames.has(packageName)) ||
    !/^[a-f0-9]{64}$/.test(metadata.secret_tool_sha256 ?? "")
  ) {
    throw new Error(`Linux Secret Service returned unexpected evidence: ${output.trim()}`);
  }
  console.log(
    JSON.stringify({
      ok: true,
      boundary: "actual Linux Secret Service",
      ...evidence,
      metadata,
    }),
  );
} finally {
  await run([docker, "image", "rm", "--force", tag], false, true);
}

async function run(command, capture = false, ignoreFailure = false) {
  const child = Bun.spawn(command, {
    cwd: import.meta.dir + "/..",
    stdin: "ignore",
    stdout: capture ? "pipe" : ignoreFailure ? "ignore" : "inherit",
    stderr: capture ? "pipe" : ignoreFailure ? "ignore" : "inherit",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    capture ? new Response(child.stdout).text() : "",
    capture ? new Response(child.stderr).text() : "",
  ]);
  if (code !== 0 && !ignoreFailure) {
    throw new Error(
      `Command failed (${code}): ${command[1]}\n${`${stdout}\n${stderr}`.slice(-4_096)}`,
    );
  }
  return stdout;
}
