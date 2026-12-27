import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type {
  AgentCanvasFleetBackupBundle,
  ExportBackupRequest,
  ExportBackupResponse,
  ImportBackupRequest,
  ImportBackupResult,
  ScheduledBackupArtifact,
  ScheduledBackupConfig,
  ScheduledBackupRecord,
  ScheduledBackupRestoreResponse,
  ScheduledBackupStateResponse,
  ScheduledBackupTrigger,
  ScheduledBackupValidationResponse,
  UpdateScheduledBackupConfigRequest,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { AGENT_CANVAS_BACKUP_POLICY } from "./policy";

const SCHEDULE_CONFIG_VERSION = 1;
const SCHEDULE_HISTORY_VERSION = 1;
const SCHEDULED_BACKUP_FORMAT = "agent-canvas-scheduled-backup";
const SCHEDULED_BACKUP_VERSION = 1;
const MIN_INTERVAL_HOURS = 1;
const MAX_INTERVAL_HOURS = 24 * 31;
const MAX_RETENTION_COUNT = 100;
const MAX_RETENTION_DAYS = 3650;
const FAILED_HISTORY_LIMIT = 20;

type BackupActions = {
  exportBackup: (request?: ExportBackupRequest) => Promise<ExportBackupResponse>;
  importBackup: (request: ImportBackupRequest) => Promise<ImportBackupResult>;
};

type StoredConfig = {
  version: typeof SCHEDULE_CONFIG_VERSION;
  config: ScheduledBackupConfig;
};

type StoredHistory = {
  version: typeof SCHEDULE_HISTORY_VERSION;
  records: ScheduledBackupRecord[];
};

export function createScheduledBackupService({
  dataDir,
  backupActions,
  assertDestinationAllowed,
  now,
}: {
  dataDir: string;
  backupActions: BackupActions;
  assertDestinationAllowed: (path: string) => void;
  now: () => string;
}) {
  const controlDir = join(dataDir, "backup-control");
  const defaultDestinationDir = join(dataDir, "backups");
  const configPath = join(controlDir, "schedule.json");
  const historyPath = join(controlDir, "history.json");
  let config = loadConfig(configPath, defaultDestinationDir);
  let history = loadHistory(historyPath);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextRunAt: string | undefined;
  let started = false;
  let running: Promise<ScheduledBackupRecord> | undefined;

  const state = (): ScheduledBackupStateResponse => ({
    config,
    policy: AGENT_CANVAS_BACKUP_POLICY,
    running: Boolean(running),
    nextRunAt,
    history: [...history],
  });

  const updateConfig = async (
    request: UpdateScheduledBackupConfigRequest,
  ): Promise<ScheduledBackupStateResponse> => {
    const destinationDir = normalizeDestination(
      request.destinationDir ?? config.destinationDir,
      defaultDestinationDir,
    );
    if (!isWithin(destinationDir, defaultDestinationDir)) {
      assertDestinationAllowed(destinationDir);
    }
    const next = normalizeConfig(
      {
        ...config,
        ...request,
        destinationDir,
        retention: { ...config.retention, ...request.retention },
      },
      defaultDestinationDir,
    );
    await mkdir(next.destinationDir, { recursive: true });
    config = next;
    await atomicWriteJson(configPath, {
      version: SCHEDULE_CONFIG_VERSION,
      config,
    } satisfies StoredConfig);
    scheduleNext();
    return state();
  };

  const runNow = () => run("manual");

  const retryBackup = async (backupId: string) => {
    const previous = await readValidArtifact(backupId);
    if (previous.bundle.format !== "agent-canvas-fleet-backup") {
      throw httpError(400, "Only partial fleet backups have per-host failures to retry.");
    }
    return run("retry", previous);
  };

  const validateBackup = (backupId: string) => validateRecord(backupId);

  const restoreBackup = async (backupId: string): Promise<ScheduledBackupRestoreResponse> => {
    const artifact = await readValidArtifact(backupId);
    const validation = await validateRecord(backupId);
    return {
      validation,
      result: await backupActions.importBackup({ bundle: artifact.bundle, mode: "merge" }),
    };
  };

  const start = () => {
    if (started) return;
    started = true;
    scheduleNext();
  };

  const stop = () => {
    started = false;
    if (timer) clearTimeout(timer);
    timer = undefined;
    nextRunAt = undefined;
  };

  async function run(
    trigger: ScheduledBackupTrigger,
    previous?: ScheduledBackupArtifact,
  ): Promise<ScheduledBackupRecord> {
    if (running) throw httpError(409, "A backup is already running.");
    const promise = performRun(trigger, previous);
    running = promise;
    try {
      return await promise;
    } finally {
      running = undefined;
      scheduleNext();
    }
  }

  async function performRun(
    trigger: ScheduledBackupTrigger,
    previous?: ScheduledBackupArtifact,
  ): Promise<ScheduledBackupRecord> {
    const id = backupId(now());
    const startedAt = now();
    const scope = previous ? "fleet" : config.scope;
    try {
      const exported = await backupActions.exportBackup({ scope });
      const bundle = previous ? mergeFleetRetry(previous.bundle, exported) : exported;
      const completedAt = now();
      const payload = JSON.stringify(bundle);
      const integrity = payloadIntegrity(payload);
      const artifact: ScheduledBackupArtifact = {
        format: SCHEDULED_BACKUP_FORMAT,
        version: SCHEDULED_BACKUP_VERSION,
        backupId: id,
        createdAt: completedAt,
        policy: AGENT_CANVAS_BACKUP_POLICY,
        integrity,
        bundle,
      };
      const fileName = `${id}.agent-canvas-backup.json`;
      await atomicWriteJson(join(config.destinationDir, fileName), artifact);
      const failures = bundle.format === "agent-canvas-fleet-backup" ? bundle.failures : [];
      const record: ScheduledBackupRecord = {
        id,
        trigger,
        retryOf: previous?.backupId,
        status:
          bundle.format === "agent-canvas-fleet-backup" && !bundle.complete
            ? "partial"
            : "complete",
        scope,
        startedAt,
        completedAt,
        destinationDir: config.destinationDir,
        fileName,
        hostCount: bundle.format === "agent-canvas-fleet-backup" ? bundle.hosts.length : 1,
        failures,
        integrity,
      };
      await recordRun(record);
      return record;
    } catch (error) {
      const record: ScheduledBackupRecord = {
        id,
        trigger,
        retryOf: previous?.backupId,
        status: "failed",
        scope,
        startedAt,
        completedAt: now(),
        destinationDir: config.destinationDir,
        hostCount: 0,
        failures: [],
        error: errorMessage(error),
      };
      await recordRun(record);
      return record;
    }
  }

  async function recordRun(record: ScheduledBackupRecord) {
    history = [record, ...history.filter((entry) => entry.id !== record.id)];
    await enforceRetention();
    await saveHistory();
  }

  async function enforceRetention() {
    const cutoff = Date.parse(now()) - config.retention.maxAgeDays * 24 * 60 * 60 * 1_000;
    const artifactRecords = history
      .filter((record) => record.fileName)
      .sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt));
    const keepArtifacts = new Set(
      artifactRecords
        .filter(
          (record, index) =>
            index < config.retention.maxBackups && Date.parse(record.completedAt) >= cutoff,
        )
        .map((record) => record.id),
    );
    const keepFailures = new Set(
      history
        .filter((record) => !record.fileName && Date.parse(record.completedAt) >= cutoff)
        .slice(0, FAILED_HISTORY_LIMIT)
        .map((record) => record.id),
    );
    const removed = history.filter(
      (record) =>
        (record.fileName && !keepArtifacts.has(record.id)) ||
        (!record.fileName && !keepFailures.has(record.id)),
    );
    history = history.filter(
      (record) => keepArtifacts.has(record.id) || keepFailures.has(record.id),
    );
    await Promise.all(
      removed.flatMap((record) =>
        record.fileName ? [rm(join(record.destinationDir, record.fileName), { force: true })] : [],
      ),
    );
  }

  async function saveHistory() {
    await atomicWriteJson(historyPath, {
      version: SCHEDULE_HISTORY_VERSION,
      records: history,
    } satisfies StoredHistory);
  }

  async function validateRecord(backupIdToValidate: string) {
    const record = findRecord(backupIdToValidate);
    const errors: string[] = [];
    if (!record.fileName || !record.integrity) {
      return {
        backupId: record.id,
        valid: false,
        compatible: false,
        errors: [record.error ?? "This run did not produce a backup artifact."],
      } satisfies ScheduledBackupValidationResponse;
    }
    let artifact: ScheduledBackupArtifact | undefined;
    try {
      artifact = JSON.parse(
        readFileSync(join(record.destinationDir, record.fileName), "utf8"),
      ) as ScheduledBackupArtifact;
    } catch (error) {
      errors.push(`Backup artifact cannot be read: ${errorMessage(error)}`);
    }
    if (!artifact) {
      return {
        backupId: record.id,
        valid: false,
        compatible: false,
        errors,
        integrity: record.integrity,
      } satisfies ScheduledBackupValidationResponse;
    }
    if (
      artifact.format !== SCHEDULED_BACKUP_FORMAT ||
      artifact.version !== SCHEDULED_BACKUP_VERSION ||
      artifact.backupId !== record.id
    ) {
      errors.push("Scheduled backup envelope is incompatible.");
    }
    const actualIntegrity = payloadIntegrity(JSON.stringify(artifact.bundle));
    if (
      actualIntegrity.payloadSha256 !== record.integrity.payloadSha256 ||
      actualIntegrity.payloadBytes !== record.integrity.payloadBytes ||
      artifact.integrity.payloadSha256 !== record.integrity.payloadSha256
    ) {
      errors.push("Backup payload integrity check failed.");
    }
    const compatible = isCompatibleBundle(artifact.bundle);
    if (!compatible) errors.push("Backup bundle version is not supported by this daemon.");
    return {
      backupId: record.id,
      valid: errors.length === 0,
      compatible,
      errors,
      integrity: actualIntegrity,
    } satisfies ScheduledBackupValidationResponse;
  }

  async function readValidArtifact(backupIdToRead: string) {
    const validation = await validateRecord(backupIdToRead);
    if (!validation.valid || !validation.compatible) {
      throw httpError(400, validation.errors.join(" ") || "Backup validation failed.");
    }
    const record = findRecord(backupIdToRead);
    return JSON.parse(
      readFileSync(join(record.destinationDir, String(record.fileName)), "utf8"),
    ) as ScheduledBackupArtifact;
  }

  function findRecord(backupIdToFind: string) {
    const record = history.find((entry) => entry.id === backupIdToFind);
    if (!record) throw httpError(404, `Unknown scheduled backup: ${backupIdToFind}`);
    return record;
  }

  function scheduleNext() {
    if (timer) clearTimeout(timer);
    timer = undefined;
    nextRunAt = undefined;
    if (!started || !config.enabled || running) return;
    const latest = history[0]?.completedAt;
    const baseMs = latest ? Date.parse(latest) : Date.parse(now());
    const dueMs = baseMs + config.intervalHours * 60 * 60 * 1_000;
    const delay = Math.max(1_000, dueMs - Date.now());
    nextRunAt = new Date(Date.now() + delay).toISOString();
    timer = setTimeout(() => {
      void run("schedule");
    }, delay);
    timer.unref?.();
  }

  return {
    state,
    updateConfig,
    runNow,
    retryBackup,
    validateBackup,
    restoreBackup,
    start,
    stop,
  };
}

function mergeFleetRetry(
  previous: ExportBackupResponse,
  current: ExportBackupResponse,
): ExportBackupResponse {
  if (
    previous.format !== "agent-canvas-fleet-backup" ||
    current.format !== "agent-canvas-fleet-backup"
  ) {
    return current;
  }
  const hosts = new Map(previous.hosts.map((entry) => [entry.hostId, entry]));
  const failures = new Map(previous.failures.map((failure) => [failure.hostId, failure]));
  for (const entry of current.hosts) {
    hosts.set(entry.hostId, entry);
    failures.delete(entry.hostId);
  }
  for (const failure of current.failures) failures.set(failure.hostId, failure);
  const orderedHostIds = [
    ...current.hosts.map((entry) => entry.hostId),
    ...previous.hosts.map((entry) => entry.hostId),
  ];
  const uniqueHostIds = orderedHostIds.filter(
    (hostId, index) => orderedHostIds.indexOf(hostId) === index,
  );
  return {
    ...current,
    complete: failures.size === 0,
    hosts: uniqueHostIds.flatMap((hostId) => {
      const entry = hosts.get(hostId);
      return entry ? [entry] : [];
    }),
    failures: [...failures.values()],
  } satisfies AgentCanvasFleetBackupBundle;
}

function payloadIntegrity(payload: string) {
  return {
    algorithm: "sha256",
    payloadSha256: createHash("sha256").update(payload).digest("hex"),
    payloadBytes: Buffer.byteLength(payload),
  } as const;
}

function isCompatibleBundle(bundle: ExportBackupResponse) {
  if (bundle.version !== 1) return false;
  if (bundle.format === "agent-canvas-portable-backup") return true;
  return bundle.hosts.every(
    (entry) => entry.bundle.format === "agent-canvas-portable-backup" && entry.bundle.version === 1,
  );
}

function backupId(timestamp: string) {
  const safeTimestamp = timestamp.replace(/[^0-9A-Za-z]/g, "-");
  return `backup-${safeTimestamp}-${randomUUID().slice(0, 8)}`;
}

function loadConfig(path: string, defaultDestinationDir: string) {
  const fallback = normalizeConfig({}, defaultDestinationDir);
  try {
    const stored = JSON.parse(readFileSync(path, "utf8")) as StoredConfig;
    if (stored.version !== SCHEDULE_CONFIG_VERSION) return fallback;
    return normalizeConfig(stored.config, defaultDestinationDir);
  } catch {
    return fallback;
  }
}

function loadHistory(path: string) {
  try {
    const stored = JSON.parse(readFileSync(path, "utf8")) as StoredHistory;
    return stored.version === SCHEDULE_HISTORY_VERSION && Array.isArray(stored.records)
      ? stored.records
      : [];
  } catch {
    return [];
  }
}

function normalizeConfig(
  value: Partial<ScheduledBackupConfig>,
  defaultDestinationDir: string,
): ScheduledBackupConfig {
  return {
    enabled: value.enabled === true,
    scope: value.scope === "local" ? "local" : "fleet",
    intervalHours: boundedInteger(value.intervalHours, 24, MIN_INTERVAL_HOURS, MAX_INTERVAL_HOURS),
    destinationDir: normalizeDestination(value.destinationDir, defaultDestinationDir),
    retention: {
      maxBackups: boundedInteger(value.retention?.maxBackups, 14, 1, MAX_RETENTION_COUNT),
      maxAgeDays: boundedInteger(value.retention?.maxAgeDays, 30, 1, MAX_RETENTION_DAYS),
    },
  };
}

function boundedInteger(value: unknown, fallback: number, min: number, max: number) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.round(number)));
}

function normalizeDestination(value: unknown, fallback: string) {
  return resolve(typeof value === "string" && value.trim() ? value.trim() : fallback);
}

function isWithin(path: string, root: string) {
  const normalizedPath = resolve(path);
  const normalizedRoot = resolve(root);
  return normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}/`);
}

async function atomicWriteJson(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value), { encoding: "utf8", mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
