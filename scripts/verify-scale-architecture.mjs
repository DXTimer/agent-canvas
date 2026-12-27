import { spawn } from "node:child_process";
import { once } from "node:events";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../packages/daemon/src/db/schema.ts";
import { rebuildUsageRollups } from "../packages/daemon/src/usage/rollup-store.ts";

const hostCount = Number(process.env.AGENT_CANVAS_SCALE_HOSTS ?? 10);
const usageRecordCount = Number(process.env.AGENT_CANVAS_SCALE_RECORDS ?? 1_000_000);
const sessionCount = Math.min(
  usageRecordCount,
  Number(process.env.AGENT_CANVAS_SCALE_SESSIONS ?? 1_000),
);
const root = resolve(".");
const workingDir = mkdtempSync(join(tmpdir(), "agent-canvas-scale-"));
const daemons = [];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function reservePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Failed to reserve an acceptance-test port."));
        return;
      }
      resolvePort({ port: address.port, server });
    });
  });
}

async function reservePorts(count) {
  const reservations = await Promise.all(Array.from({ length: count }, reservePort));
  const ports = reservations.map(({ port }) => port);
  await Promise.all(
    reservations.map(
      ({ server }) =>
        new Promise((resolveClose, reject) =>
          server.close((error) => (error ? reject(error) : resolveClose())),
        ),
    ),
  );
  return ports;
}

function initializeHostDatabase(dataDir) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const database = new Database(join(dataDir, "agent-canvas.sqlite"));
  initializeDaemonDatabase(database);
  return database;
}

const CONTROLLER_HOST_ID = "scale-host-0";

/**
 * The controller signs its fleet fan-out with the identity in its own data
 * dir, and every peer verifies that signature against its `trusted_daemons`
 * row for the controller. `loadDaemonIdentity` only generates a key when
 * `identity.json` is absent, so writing one up front lets us seed the peers
 * with the matching public key before anything boots.
 */
function seedControllerIdentity(dataDir) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const keyPair = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const identity = { publicKey: keyPair.publicKey, privateKey: keyPair.privateKey };
  writeFileSync(join(dataDir, "identity.json"), `${JSON.stringify(identity, null, 2)}\n`, {
    mode: 0o600,
  });
  return identity;
}

/**
 * Pairing is MUTUAL. Seeding trust only into the controller (as this fixture
 * originally did) leaves every peer answering the controller's signed fan-out
 * with 401 "Untrusted daemon", which surfaces as a permanently partial fleet
 * refresh rather than as an auth error.
 */
function seedPeerTrustOfController(dataDir, controllerPublicKey, timestamp) {
  const database = initializeHostDatabase(dataDir);
  database
    .prepare(
      `INSERT INTO trusted_daemons (
         host_id, public_key_pem, paired_at, approved_roots_json,
         allowed_runtime_adapters_json, allowed_source_sensitivities_json,
         terminal_permission, read_only, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      CONTROLLER_HOST_ID,
      controllerPublicKey,
      timestamp,
      JSON.stringify([root]),
      '["claude-code","codex-cli"]',
      '["public","internal"]',
      0,
      0,
      timestamp,
    );
  database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  database.close();
}

function seedController(dataDir, ports) {
  const database = initializeHostDatabase(dataDir);
  database.exec("PRAGMA synchronous = OFF");
  const timestamp = "2026-07-31T00:00:00.000Z";
  const insertSession = database.prepare(`
    INSERT INTO sessions (
      id, host_id, context_id, runtime_adapter, status, title, prompt, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  database.transaction(() => {
    for (let index = 0; index < sessionCount; index += 1) {
      insertSession.run(
        `scale-session-${index}`,
        "scale-host-0",
        "scale-context",
        index % 2 ? "codex-cli" : "claude-code",
        "finished",
        `Scale session ${index}`,
        "",
        timestamp,
        timestamp,
      );
    }
  })();

  const insertUsage = database.prepare(`
    INSERT INTO session_usage (
      id,
      session_id,
      host_id,
      runtime_adapter,
      source,
      scope,
      input_tokens,
      cached_input_tokens,
      cache_creation_input_tokens,
      cache_read_input_tokens,
      cache_write_input_tokens,
      output_tokens,
      reasoning_output_tokens,
      total_tokens,
      total_cost_usd,
      duration_ms,
      num_turns,
      model,
      usage_relation,
      usage_kind,
      timestamp
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  database.transaction(() => {
    for (let index = 0; index < usageRecordCount; index += 1) {
      const day = String((index % 28) + 1).padStart(2, "0");
      insertUsage.run(
        `scale-usage-${String(index).padStart(8, "0")}`,
        `scale-session-${index % sessionCount}`,
        "scale-host-0",
        index % 2 ? "codex-cli" : "claude-code",
        "scale-acceptance",
        "turn",
        100,
        0,
        0,
        0,
        0,
        50,
        0,
        150,
        0.001,
        10,
        1,
        index % 3 ? "gpt-5" : "claude",
        index % 10 ? "direct" : "child",
        "request",
        `2026-07-${day}T12:00:00.000Z`,
      );
    }
  })();
  rebuildUsageRollups(database);

  const insertHost = database.prepare(`
    INSERT INTO hosts (
      id,
      name,
      address,
      daemon_version,
      capabilities_json,
      last_seen,
      status,
      reachable_via,
      resources_json,
      pairing_json,
      release_json
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertTrust = database.prepare(`
    INSERT INTO trusted_daemons (
      host_id,
      public_key_pem,
      paired_at,
      approved_roots_json,
      allowed_runtime_adapters_json,
      allowed_source_sensitivities_json,
      terminal_permission,
      read_only,
      updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (let index = 1; index < hostCount; index += 1) {
    const address = `http://127.0.0.1:${ports[index]}`;
    const publicKey = `scale-acceptance-public-key-${index}`;
    insertHost.run(
      `scale-host-${index}`,
      `Scale host ${index}`,
      address,
      "scale-acceptance",
      "[]",
      timestamp,
      "online",
      "tailscale",
      null,
      JSON.stringify({
        state: "paired",
        lastSeen: timestamp,
        address,
        publicKey,
        pairedAt: timestamp,
        readOnly: true,
      }),
      null,
    );
    insertTrust.run(
      `scale-host-${index}`,
      publicKey,
      timestamp,
      "[]",
      '["claude-code","codex-cli"]',
      '["public","internal"]',
      0,
      1,
      timestamp,
    );
  }
  database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  database.close();
}

function startDaemon(index, port, dataDir) {
  const child = spawn("bun", ["packages/daemon/src/index.ts"], {
    cwd: root,
    env: {
      ...process.env,
      AGENT_CANVAS_DAEMON_PORT: String(port),
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_DATA_DIR: dataDir,
      AGENT_CANVAS_ALLOWED_ROOTS: root,
      AGENT_CANVAS_HOST_ID: `scale-host-${index}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const capture = (chunk) => {
    output = `${output}${chunk.toString()}`.slice(-50_000);
  };
  child.stdout.on("data", capture);
  child.stderr.on("data", capture);
  const daemon = { child, output: () => output, port, index };
  daemons.push(daemon);
  return daemon;
}

async function waitForDaemon(daemon) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${daemon.port}/health`);
      if (response.ok) return;
    } catch {
      await Bun.sleep(100);
    }
  }
  throw new Error(`Scale host ${daemon.index} did not become healthy.\n${daemon.output()}`);
}

async function stopDaemon(daemon) {
  if (daemon.child.exitCode !== null) return;
  daemon.child.kill("SIGTERM");
  await Promise.race([once(daemon.child, "exit"), Bun.sleep(1_500)]);
  if (daemon.child.exitCode === null) daemon.child.kill("SIGKILL");
}

async function timedJson(baseUrl, path) {
  const startedAt = performance.now();
  const response = await fetch(`${baseUrl}${path}`);
  const body = await response.text();
  const elapsedMs = Math.round(performance.now() - startedAt);
  if (!response.ok) {
    throw new Error(`${path} returned ${response.status}: ${body.slice(0, 1_000)}`);
  }
  return { elapsedMs, bytes: Buffer.byteLength(body), value: JSON.parse(body) };
}

function within(result, limitMs, label) {
  assert(
    result.elapsedMs <= limitMs,
    `${label} took ${result.elapsedMs}ms; expected <= ${limitMs}ms.`,
  );
}

try {
  assert(Number.isSafeInteger(hostCount) && hostCount >= 2, "Scale host count must be >= 2.");
  assert(
    Number.isSafeInteger(usageRecordCount) && usageRecordCount >= 1,
    "Scale usage record count must be positive.",
  );
  const ports = await reservePorts(hostCount);
  const dataDirs = Array.from({ length: hostCount }, (_, index) =>
    join(workingDir, `host-${index}`),
  );
  const controllerIdentity = seedControllerIdentity(dataDirs[0]);
  for (let index = 1; index < hostCount; index += 1) {
    seedPeerTrustOfController(
      dataDirs[index],
      controllerIdentity.publicKey,
      "2026-07-31T00:00:00.000Z",
    );
  }
  seedController(dataDirs[0], ports);

  for (let index = 1; index < hostCount; index += 1) {
    startDaemon(index, ports[index], dataDirs[index]);
  }
  await Promise.all(daemons.map(waitForDaemon));
  const controller = startDaemon(0, ports[0], dataDirs[0]);
  await waitForDaemon(controller);
  const baseUrl = `http://127.0.0.1:${ports[0]}`;

  const localBootstrap = await timedJson(baseUrl, "/api/bootstrap?scope=local");
  within(localBootstrap, 1_000, "Local bootstrap");
  assert(localBootstrap.bytes < 2_000_000, "Local bootstrap exceeded the 2MB payload bound.");
  assert(localBootstrap.value.sessions.length <= 225, "Local bootstrap sessions were unbounded.");
  assert(localBootstrap.value.truncated.sessions, "Local bootstrap did not report truncation.");

  const coldFleetBootstrap = await timedJson(baseUrl, "/api/bootstrap?scope=fleet");
  within(coldFleetBootstrap, 1_000, "Cold cached fleet bootstrap");
  assert(
    coldFleetBootstrap.value.partial,
    `A cold fleet cache must report partial data: ${JSON.stringify({
      freshness: coldFleetBootstrap.value.freshness,
      failures: coldFleetBootstrap.value.failures,
      hosts: coldFleetBootstrap.value.hosts.map((host) => ({
        id: host.id,
        pairing: host.pairing?.state,
      })),
    })}`,
  );
  assert(
    coldFleetBootstrap.value.freshness.filter((item) => item.state === "missing").length ===
      hostCount - 1,
    "Cold fleet cache did not report every missing remote projection.",
  );

  const refreshedFleetBootstrap = await timedJson(
    baseUrl,
    "/api/bootstrap?scope=fleet&refresh=wait",
  );
  within(refreshedFleetBootstrap, 4_000, "Parallel fleet projection refresh");
  assert(
    !refreshedFleetBootstrap.value.partial,
    `Healthy fleet refresh unexpectedly became partial: ${JSON.stringify({
      failures: refreshedFleetBootstrap.value.failures,
      freshness: refreshedFleetBootstrap.value.freshness,
      hosts: refreshedFleetBootstrap.value.hosts.map((host) => ({
        id: host.id,
        pairing: host.pairing?.state,
        address: host.address,
      })),
    })}`,
  );
  assert(
    refreshedFleetBootstrap.value.hosts.length === hostCount,
    `Expected ${hostCount} hosts after refresh.`,
  );
  assert(
    refreshedFleetBootstrap.value.freshness.every((item) => item.state === "fresh"),
    "Healthy fleet refresh did not produce fresh projections.",
  );

  const cachedFleetBootstrap = await timedJson(baseUrl, "/api/bootstrap?scope=fleet");
  within(cachedFleetBootstrap, 1_000, "Warm cached fleet bootstrap");
  assert(cachedFleetBootstrap.bytes < 5_000_000, "Fleet bootstrap exceeded the 5MB payload bound.");

  const usageSummary = await timedJson(baseUrl, "/api/usage/summary?scope=local");
  within(usageSummary, 1_000, "Million-record usage summary");
  assert(
    usageSummary.value.totals.records === usageRecordCount,
    "Usage summary did not include every seeded record.",
  );
  assert(usageSummary.value.sessions.length <= 200, "Usage session ranking was unbounded.");

  const rangeSummary = await timedJson(
    baseUrl,
    "/api/usage/summary?scope=local&from=2026-07-07T18%3A00%3A00.000Z&to=2026-07-31T00%3A00%3A00.000Z",
  );
  within(rangeSummary, 1_000, "Date-filtered million-record usage summary");
  assert(
    rangeSummary.value.totals.records > 0 && rangeSummary.value.totals.records < usageRecordCount,
    "Date-filtered usage summary returned an invalid record count.",
  );

  const usagePage = await timedJson(baseUrl, "/api/usage/page?scope=local&limit=100");
  within(usagePage, 1_000, "Usage keyset page");
  assert(usagePage.value.records.length === 100, "Usage page did not honor its limit.");
  assert(usagePage.value.nextCursor, "Usage page did not return a continuation cursor.");

  const sessionPage = await timedJson(baseUrl, "/api/sessions/page?scope=local&limit=100");
  within(sessionPage, 1_000, "Session keyset page");
  assert(sessionPage.value.sessions.length === 100, "Session page did not honor its limit.");
  assert(sessionPage.value.nextCursor, "Session page did not return a continuation cursor.");

  const failedRemote = daemons.find((daemon) => daemon.index === hostCount - 1);
  await stopDaemon(failedRemote);
  const degradedRefresh = await timedJson(baseUrl, "/api/bootstrap?scope=fleet&refresh=wait");
  within(degradedRefresh, 4_000, "Degraded fleet projection refresh");
  assert(degradedRefresh.value.partial, "A failed remote host did not mark the fleet partial.");
  assert(
    degradedRefresh.value.failures.some(
      (failure) => failure.hostId === `scale-host-${hostCount - 1}`,
    ),
    "The failed remote host was not identified.",
  );
  assert(
    degradedRefresh.value.hosts.length === hostCount,
    "A remote failure discarded its last-known-good projection.",
  );

  const result = {
    verified: true,
    provider: "real Agent Canvas daemon processes",
    hosts: hostCount,
    usageRecords: usageRecordCount,
    latencyMs: {
      localBootstrap: localBootstrap.elapsedMs,
      coldFleetBootstrap: coldFleetBootstrap.elapsedMs,
      fleetRefresh: refreshedFleetBootstrap.elapsedMs,
      cachedFleetBootstrap: cachedFleetBootstrap.elapsedMs,
      usageSummary: usageSummary.elapsedMs,
      rangeSummary: rangeSummary.elapsedMs,
      usagePage: usagePage.elapsedMs,
      sessionPage: sessionPage.elapsedMs,
      degradedFleetRefresh: degradedRefresh.elapsedMs,
    },
    payloadBytes: {
      localBootstrap: localBootstrap.bytes,
      fleetBootstrap: cachedFleetBootstrap.bytes,
      usageSummary: usageSummary.bytes,
      usagePage: usagePage.bytes,
    },
  };
  console.log(JSON.stringify(result, null, 2));
} finally {
  await Promise.allSettled(daemons.map(stopDaemon));
  rmSync(workingDir, { recursive: true, force: true });
}
