import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { SourceControlError } from "./service";
import {
  sourceControlMutationObservation,
  type SourceControlMutationEvidence,
} from "./mutation-observation";

const exec = promisify(execFile);
const canonical = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(canonical).join(",")}]`
    : value && typeof value === "object"
      ? `{${Object.keys(value)
          .sort()
          .map(
            (key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`,
          )
          .join(",")}}`
      : (JSON.stringify(value) ?? "null");
export interface SourceControlMutationRecord {
  id: string;
  fingerprint: string;
  sessionId: string;
  route: string;
  method: string;
  input: unknown;
  state: "pending" | "uncertain" | "succeeded" | "rejected";
  createdAt: string;
  updatedAt: string;
  result?: unknown;
  evidence?: SourceControlMutationEvidence;
}

/** Write-ahead delivery fencing. An uncertain request is never dispatched again. */
export class SourceControlMutationJournal {
  private async directory(repositoryPath: string) {
    const common = (
      await exec("git", ["rev-parse", "--git-common-dir"], {
        cwd: repositoryPath,
        encoding: "utf8",
        timeout: 10_000,
      })
    ).stdout.trim();
    const directory = resolve(repositoryPath, common, "agent-canvas-source-mutations");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return directory;
  }
  private async save(path: string, record: SourceControlMutationRecord) {
    const temp = `${path}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(record), { mode: 0o600 });
    await rename(temp, path);
  }
  async list(repositoryPath: string, sessionId: string) {
    const directory = await this.directory(repositoryPath);
    const records = await Promise.all(
      (await readdir(directory))
        .filter((name) => name.endsWith(".json"))
        .map(
          async (name) =>
            JSON.parse(
              await readFile(join(directory, name), "utf8"),
            ) as SourceControlMutationRecord,
        ),
    );
    return records
      .filter((record) => record.sessionId === sessionId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async run<T>(
    input: {
      repositoryPath: string;
      sessionId: string;
      route: string;
      method: string;
      body: unknown;
      operationId?: string;
      gitTransport?: boolean;
    },
    operation: () => Promise<T>,
  ): Promise<T> {
    if (input.operationId && !/^[a-f0-9-]{36}$/i.test(input.operationId))
      throw new SourceControlError("invalid", "Invalid source-control operation ID.");
    const fingerprint = createHash("sha256")
      .update(canonical([input.sessionId, input.route, input.method, input.body]))
      .digest("hex");
    const unresolved = (await this.list(input.repositoryPath, input.sessionId)).find(
      (record) =>
        record.route === input.route &&
        record.method === input.method &&
        record.fingerprint !== fingerprint &&
        (record.state === "pending" || record.state === "uncertain"),
    );
    if (unresolved)
      throw new SourceControlError(
        "conflict",
        `Source-control operation ${unresolved.id} on this action is unresolved. Changing the request does not make another delivery safe.`,
      );
    const directory = await this.directory(input.repositoryPath),
      path = join(directory, `${fingerprint}.json`),
      lock = `${path}.lock`;
    try {
      await mkdir(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new SourceControlError(
          "conflict",
          "This source-control operation is running or requires reconciliation after interruption.",
        );
      throw error;
    }
    try {
      const previous = await readFile(path, "utf8").then(
        (text) => JSON.parse(text) as SourceControlMutationRecord,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        },
      );
      if (previous?.state === "pending" || previous?.state === "uncertain")
        throw new SourceControlError(
          "conflict",
          `Source-control operation ${previous.id} has uncertain delivery. Inspect the provider before reconciling; retry is blocked.`,
        );
      if (previous?.state === "succeeded" && previous.id === input.operationId)
        return previous.result as T;
      const now = new Date().toISOString();
      const record: SourceControlMutationRecord = {
        id: input.operationId ?? randomUUID(),
        fingerprint,
        sessionId: input.sessionId,
        route: input.route,
        method: input.method,
        input: input.body,
        state: "pending",
        createdAt: now,
        updatedAt: now,
      };
      await this.save(path, record);
      const observation = {
        uncertain: input.gitTransport ?? false,
        writes: 0,
        persistEvidence: async (evidence: SourceControlMutationEvidence) => {
          record.evidence = { ...record.evidence, ...evidence };
          await this.save(path, record);
        },
      };
      try {
        const result = await sourceControlMutationObservation.run(observation, operation);
        await this.save(path, {
          ...record,
          state: "succeeded",
          updatedAt: new Date().toISOString(),
          result,
        });
        return result;
      } catch (error) {
        await this.save(path, {
          ...record,
          state: observation.uncertain ? "uncertain" : "rejected",
          updatedAt: new Date().toISOString(),
        });
        if (observation.uncertain)
          throw new SourceControlError(
            "conflict",
            `Source-control operation ${record.id} may have reached the provider. Refresh its state; automatic or manual retry is blocked until reconciliation.${error instanceof SourceControlError ? ` ${error.message}` : ""}`,
          );
        throw error;
      }
    } finally {
      await rm(lock, { recursive: true, force: true });
    }
  }
  /** A read-only provider proof must establish the operation's resulting state. */
  async reconcile(
    repositoryPath: string,
    sessionId: string,
    operationId: string,
    prove: (record: SourceControlMutationRecord) => Promise<unknown | undefined>,
  ) {
    const record = (await this.list(repositoryPath, sessionId)).find(
      (row) => row.id === operationId,
    );
    if (!record)
      throw new SourceControlError("not-found", "Source-control operation was not found.");
    if (record.state === "succeeded" || record.state === "rejected") return record;
    const result = await prove(record);
    if (result === undefined)
      throw new SourceControlError(
        "conflict",
        "The provider has not proved this operation's outcome. Delivery remains fenced; inspect it on the provider.",
      );
    const updated = {
      ...record,
      state: "succeeded" as const,
      result,
      updatedAt: new Date().toISOString(),
    };
    await this.save(
      join(await this.directory(repositoryPath), `${record.fingerprint}.json`),
      updated,
    );
    // A crashed daemon can leave a lock; proof of completion makes its removal safe.
    await rm(join(await this.directory(repositoryPath), `${record.fingerprint}.json.lock`), {
      recursive: true,
      force: true,
    });
    return updated;
  }
}
