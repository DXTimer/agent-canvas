import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type {
  CodexRuntimeAction,
  CodexRuntimeInstallation,
  CodexRuntimeJob,
  CodexRuntimeManifest,
  CodexRuntimeSettings,
  CodexRuntimeState,
} from "@agent-canvas/shared";
import { registerCommandResolver } from "../system/commands";
import {
  agentRuntimeEnvironment,
  CODEX_RUNTIME_AUTH_ENV_KEYS,
} from "../sessions/agent-runtime-environment";
import { discoverCodexRuntimes } from "./discovery";
import { codexRuntimeLeases, setCodexIdentityResolver, trackCodexProcess } from "./processes";
import {
  compareCodexVersions,
  currentCodexIdentity,
  initializeCodex,
  openCodexClient,
} from "./probe";
import {
  codexTarget,
  installCodexRelease,
  readCodexManifest,
  CodexReleaseAccessError,
} from "./releases";

type Options = {
  db: {
    prepare(sql: string): { get(...args: unknown[]): unknown; run(...args: unknown[]): unknown };
  };
  hostId: string;
  directory: string;
  explicitPaths?: () => string[];
  authEnvironment: () => NodeJS.ProcessEnv;
  available?: () => void;
  refreshSessions: () => Promise<string[]>;
  discover?: () => Promise<CodexRuntimeInstallation[]>;
  manifest?: (signal?: AbortSignal) => Promise<CodexRuntimeManifest>;
  install?: typeof installCodexRelease;
  register?: boolean;
};
type Saved = {
  settings: CodexRuntimeSettings;
  jobs: CodexRuntimeJob[];
  manifest?: CodexRuntimeManifest;
  /** A missing or externally replaced installation must not erase migrated-state protection. */
  minimumVersion?: string;
};
const unfinished = (job: CodexRuntimeJob) => ["queued", "running", "waiting"].includes(job.state);
export class CodexRuntimeService {
  private installations: CodexRuntimeInstallation[] = [];
  private saved: Saved;
  private account: CodexRuntimeState["account"] = "unknown";
  private manifest?: CodexRuntimeManifest;
  private active?: { job: CodexRuntimeJob; controller: AbortController };
  private timer?: ReturnType<typeof setInterval>;
  private discoverFlight?: Promise<void>;
  private discoveryReadsAccount = false;
  private draining?: Promise<void>;
  private stopped = false;
  constructor(private options: Options) {
    const row = options.db
      .prepare("SELECT value_json FROM codex_runtime_state WHERE host_id = ?")
      .get(options.hostId) as { value_json: string } | undefined;
    this.saved = row
      ? JSON.parse(row.value_json)
      : { settings: { automaticUpdates: true }, jobs: [] };
    this.manifest = this.saved.manifest;
    for (const job of this.saved.jobs)
      if (unfinished(job)) {
        job.state = "failed";
        job.stage = "Interrupted by daemon restart";
        job.error = "Retry the operation.";
        delete job.login;
      }
    this.save();
  }
  private save() {
    this.options.db
      .prepare(
        "INSERT INTO codex_runtime_state(host_id, value_json) VALUES (?, ?) ON CONFLICT(host_id) DO UPDATE SET value_json = excluded.value_json",
      )
      .run(this.options.hostId, JSON.stringify(this.saved));
  }
  selected() {
    return this.installations.find(
      (item) =>
        item.id === this.saved.settings.selectedId &&
        item.usable &&
        (!this.saved.minimumVersion ||
          compareCodexVersions(item.version, this.saved.minimumVersion) >= 0),
    );
  }
  /** Only the exact selected, promoted managed binary can extend conductor acceptance. */
  acceptsConductorRuntime(executable: string, version: string) {
    const selected = this.selected();
    if (
      !selected ||
      selected.source !== "managed" ||
      selected.executable !== executable ||
      selected.version !== version
    )
      return false;
    const current = currentCodexIdentity(executable);
    if (!current || current.fingerprint !== selected.fingerprint) return false;
    return (
      this.manifest?.releases.some(
        (release) =>
          release.target === codexTarget() &&
          release.version === version &&
          release.executableSha256 === current.fingerprint,
      ) === true
    );
  }
  state(): CodexRuntimeState {
    return structuredClone({
      hostId: this.options.hostId,
      installations: this.installations,
      selected: this.selected(),
      settings: this.saved.settings,
      running: codexRuntimeLeases(),
      jobs: this.saved.jobs,
      account: this.account,
      recommendedVersion: this.recommendation()?.version,
    });
  }
  async start(schedule = true) {
    await mkdir(this.options.directory, { recursive: true, mode: 0o700 });
    for (const entry of await readdir(this.options.directory))
      if (entry.startsWith(".staging-"))
        await rm(join(this.options.directory, entry), { recursive: true, force: true });
    await this.discover();
    if (this.options.register !== false) {
      registerCommandResolver("codex", () => this.selected()?.executable ?? "");
      setCodexIdentityResolver(currentCodexIdentity);
    }
    this.options.available?.();
    if (schedule) this.schedule();
  }
  schedule() {
    this.timer = setInterval(() => void this.tick().catch(() => {}), 60000);
    this.timer.unref();
    void this.tick().catch(() => {});
  }
  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.active?.controller.abort();
  }
  async shutdown() {
    this.stop();
    await this.draining;
    await this.discoverFlight;
  }
  private authEnvironment() {
    return agentRuntimeEnvironment({}, this.options.authEnvironment(), CODEX_RUNTIME_AUTH_ENV_KEYS);
  }
  private requestDrain() {
    if (this.draining || this.stopped) return;
    this.draining = this.drain().finally(() => {
      this.draining = undefined;
      if (!this.stopped && this.saved.jobs.some((job) => job.state === "queued"))
        queueMicrotask(() => this.requestDrain());
    });
    void this.draining.catch(() => {});
  }
  private recommendation() {
    let target: string;
    try {
      target = codexTarget();
    } catch {
      return undefined;
    }
    return this.manifest?.releases
      .filter(
        (item) =>
          item.target === target &&
          (!this.saved.settings.pinnedVersion ||
            item.version === this.saved.settings.pinnedVersion),
      )
      .sort((a, b) => compareCodexVersions(b.version, a.version))[0];
  }
  private async tick() {
    if (this.active) return;
    const previous = this.selected()?.generation;
    await this.discover(false);
    if (this.stopped) return;
    if (previous && this.selected()?.generation !== previous) this.enqueue("refresh");
    const waiting = this.saved.jobs.find(
      (job) => job.action === "refresh" && job.state === "waiting",
    );
    if (waiting) {
      waiting.state = "queued";
      this.requestDrain();
      return;
    }
    const last = Date.parse(this.saved.settings.lastCheckedAt ?? "1970-01-01");
    if (
      this.selected()?.source === "managed" &&
      this.saved.settings.automaticUpdates &&
      Date.now() - last > 24 * 3600000 + this.jitter()
    )
      this.act({ action: "check" });
  }
  private jitter() {
    return (
      parseInt(this.options.hostId.replace(/[^a-f0-9]/g, "").slice(0, 6) || "0", 16) % (15 * 60000)
    );
  }
  async discover(checkAccount = true) {
    if (this.discoverFlight) {
      const needsAccount = checkAccount && !this.discoveryReadsAccount;
      await this.discoverFlight;
      if (needsAccount && !this.stopped) await this.discover(true);
      return;
    }
    this.discoveryReadsAccount = checkAccount;
    this.discoverFlight = (async () => {
      const previousGeneration = this.selected()?.generation;
      const previous = JSON.stringify(this.installations);
      this.installations = await (this.options.discover?.() ??
        discoverCodexRuntimes(this.options.directory, this.options.explicitPaths?.()));
      if (!this.saved.settings.selectedId)
        this.saved.settings.selectedId = this.installations.find((item) => item.usable)?.id;
      this.save();
      if (previous !== JSON.stringify(this.installations)) this.options.available?.();
      const selected = this.selected();
      if (
        selected &&
        selected.version !== "unknown" &&
        (!this.saved.minimumVersion ||
          compareCodexVersions(selected.version, this.saved.minimumVersion) > 0)
      ) {
        this.saved.minimumVersion = selected.version;
        this.save();
      }
      if (
        previousGeneration &&
        selected &&
        selected.generation !== previousGeneration &&
        !this.stopped
      )
        this.enqueue("refresh");
      if (checkAccount) this.account = "unknown";
      if (selected && checkAccount) {
        const rpc = openCodexClient(selected.executable, this.authEnvironment());
        trackCodexProcess(rpc.child, selected.executable);
        try {
          await initializeCodex(rpc.client);
          const account = (await rpc.client.request("account/read", {}, { timeoutMs: 5000 })) as {
            account?: unknown;
            requiresOpenaiAuth?: boolean;
          };
          this.account =
            account.account || account.requiresOpenaiAuth === false ? "signed_in" : "signed_out";
        } catch {
          /* Unknown is not signed out or a reason to overwrite credentials. */
        } finally {
          rpc.close();
        }
      }
    })().finally(() => {
      this.discoverFlight = undefined;
      this.discoveryReadsAccount = false;
    });
    return this.discoverFlight;
  }
  act(action: CodexRuntimeAction) {
    if (this.stopped) throw new Error("The host daemon is stopping. Retry after it restarts.");
    if (action.action === "cancel") {
      const job = this.saved.jobs.find((item) => item.id === action.jobId);
      if (!job || !unfinished(job))
        throw new Error("This Codex operation is no longer cancellable.");
      job.state = "cancelled";
      job.stage = "Cancelled";
      delete job.login;
      if (this.active?.job.id === job.id) this.active.controller.abort();
      this.save();
      return this.state();
    }
    if (action.action === "configure") {
      if (this.active)
        throw new Error("Wait for the current Codex operation before changing its settings.");
      if (action.selectedId !== undefined) {
        if (
          action.selectedId !== null &&
          !this.installations.some((item) => item.id === action.selectedId && item.usable)
        )
          throw new Error("Choose an available Codex installation.");
        const candidate = this.installations.find((item) => item.id === action.selectedId);
        if (
          candidate &&
          this.saved.minimumVersion &&
          compareCodexVersions(candidate.version, this.saved.minimumVersion) < 0
        )
          throw new Error(
            "This installation is older than a previously selected Codex runtime. Choose a newer installation to preserve existing session state.",
          );
        this.saved.settings.selectedId =
          action.selectedId ?? this.installations.find((item) => item.usable)?.id;
        this.account = "unknown";
        this.options.available?.();
        this.enqueue("discover");
      }
      if (action.automaticUpdates !== undefined)
        this.saved.settings.automaticUpdates = action.automaticUpdates;
      if (action.pinnedVersion !== undefined) {
        if (action.pinnedVersion !== null && !/^\d+\.\d+\.\d+$/.test(action.pinnedVersion))
          throw new Error("Pin an exact stable version, for example 0.160.0.");
        this.saved.settings.pinnedVersion = action.pinnedVersion ?? undefined;
      }
      this.save();
      const job = this.enqueue("refresh");
      return { ...this.state(), jobId: job.id };
    }
    if (action.action === "login") {
      const existing = this.saved.jobs.find((job) => job.action === "login" && unfinished(job));
      if (existing && this.loginModes.get(existing.id) !== action.deviceCode)
        throw new Error(
          "Sign-in is already in progress. Cancel it before changing the login flow.",
        );
    }
    const job = this.enqueue(action.action);
    if (action.action === "login") this.loginModes.set(job.id, action.deviceCode);
    return { ...this.state(), jobId: job.id };
  }
  private loginModes = new Map<string, boolean>();
  private enqueue(action: CodexRuntimeJob["action"]) {
    const existing = this.saved.jobs.find((job) => job.action === action && unfinished(job));
    if (existing) {
      if (existing.state === "waiting") {
        existing.state = "queued";
        this.stage(existing, "Queued");
        queueMicrotask(() => this.requestDrain());
      }
      return existing;
    }
    const at = new Date().toISOString();
    const job: CodexRuntimeJob = {
      id: randomUUID(),
      action,
      state: "queued",
      stage: "Queued",
      createdAt: at,
      updatedAt: at,
    };
    this.saved.jobs = [
      ...this.saved.jobs.filter((item) => unfinished(item)).slice(-10),
      ...this.saved.jobs.filter((item) => !unfinished(item)).slice(-15),
      job,
    ];
    this.save();
    queueMicrotask(() => this.requestDrain());
    return job;
  }
  private stage(job: CodexRuntimeJob, stage: string) {
    job.stage = stage;
    job.updatedAt = new Date().toISOString();
    this.save();
  }
  private async drain() {
    if (this.active) return;
    const job = this.saved.jobs.find((item) => item.state === "queued");
    if (!job) return;
    const controller = new AbortController();
    this.active = { job, controller };
    job.state = "running";
    this.stage(job, "Starting");
    try {
      if (job.action === "discover") await this.discover();
      else if (job.action === "login") await this.login(job, controller.signal);
      else if (job.action === "refresh") {
        const waiting = await this.options.refreshSessions();
        if (waiting.length) {
          job.state = "waiting";
          this.stage(
            job,
            `Waiting for ${waiting.length} active or unavailable chat${waiting.length === 1 ? "" : "s"}`,
          );
          return;
        }
      } else {
        if (job.action === "check") {
          this.stage(job, "Refreshing Codex installation and account status");
          await this.discover();
          controller.signal.throwIfAborted();
        }
        this.stage(job, "Checking recommended Codex releases");
        // Persist attempts as well as successes so offline hosts do not hammer the feed.
        this.saved.settings.lastCheckedAt = new Date().toISOString();
        this.save();
        this.manifest = await (this.options.manifest ?? readCodexManifest)(controller.signal);
        this.saved.manifest = this.manifest;
        this.save();
        const release = this.recommendation();
        if (!release)
          throw new CodexSetupError(
            "A verified Codex release is not available for this host or pinned version yet. Check Advanced for the selected version.",
          );
        const current = this.selected();
        const install =
          job.action === "setup" ||
          job.action === "update" ||
          (current?.source === "managed" &&
            this.saved.settings.automaticUpdates &&
            compareCodexVersions(release.version, current.version) > 0);
        if (
          (this.saved.minimumVersion &&
            compareCodexVersions(release.version, this.saved.minimumVersion) < 0) ||
          (current && compareCodexVersions(release.version, current.version) < 0) ||
          this.installations.some(
            (item) =>
              item.version !== "unknown" && compareCodexVersions(release.version, item.version) < 0,
          ) ||
          codexRuntimeLeases().some(
            (lease) =>
              lease.runtime.version !== "unknown" &&
              compareCodexVersions(release.version, lease.runtime.version) < 0,
          )
        )
          throw new CodexSetupError(
            "This version is older than an installed runtime. Codex downgrades are disabled to preserve existing session state. Choose the newer installation in Advanced, or wait for a newer verified release.",
          );
        if (install) {
          const runtime = await (this.options.install ?? installCodexRelease)(
            this.options.directory,
            release,
            controller.signal,
            (value) => this.stage(job, value),
          );
          controller.signal.throwIfAborted();
          this.installations = [
            ...this.installations.filter((item) => item.id !== runtime.id),
            runtime,
          ];
          this.saved.settings.selectedId = runtime.id;
          this.save();
          if (job.action === "setup" && current?.source !== "managed")
            this.saved.settings.automaticUpdates = true;
          this.options.available?.();
          await this.discover();
          this.enqueue("refresh");
        }
      }
      if (!controller.signal.aborted) {
        job.state = "completed";
        this.stage(job, "Completed");
      }
    } catch (error) {
      if (controller.signal.aborted) {
        job.state = "cancelled";
        this.stage(job, "Cancelled");
      } else {
        job.state = "failed";
        job.error =
          error instanceof CodexSetupError || error instanceof CodexReleaseAccessError
            ? error.message
            : job.action === "login"
              ? "Sign-in failed or expired. Retry locally in your browser. For a remote host, enable device-code login in ChatGPT security settings; if your organization disables it, sign in with Codex directly on that host, then Check now."
              : "The Codex operation failed. Check the connection and selected installation, then retry. The previous installation and chat identity were retained.";
        this.stage(job, "Could not complete Codex operation");
      }
    } finally {
      delete job.login;
      this.loginModes.delete(job.id);
      this.active = undefined;
      this.save();
    }
  }
  private async login(job: CodexRuntimeJob, signal: AbortSignal) {
    const selected = this.selected();
    if (!selected) throw new Error("Set up Codex first.");
    const rpc = openCodexClient(selected.executable, this.authEnvironment());
    trackCodexProcess(rpc.child, selected.executable);
    try {
      await initializeCodex(rpc.client, signal);
      const complete = new Promise<void>((resolve, reject) => {
        rpc.client.onNotification((method, params) => {
          if (method === "account/login/completed") {
            const result = params as { success?: boolean };
            if (result.success) resolve();
            else
              reject(new Error("Codex login failed. Enable device-code login for a remote host."));
          }
        });
        signal.addEventListener("abort", () => reject(new Error("Cancelled")), { once: true });
        rpc.child.once("exit", () =>
          reject(
            new CodexSetupError(
              "Codex closed its sign-in connection. Retry signing in, or sign in with Codex directly on this host.",
            ),
          ),
        );
        rpc.child.once("error", () =>
          reject(
            new CodexSetupError(
              "Codex could not start its sign-in connection. Rediscover or set up Codex, then retry.",
            ),
          ),
        );
      });
      // Attach a rejection handler before login/start can fail.
      void complete.catch(() => {});
      const result = (await rpc.client.request(
        "account/login/start",
        { type: this.loginModes.get(job.id) ? "chatgptDeviceCode" : "chatgpt" },
        { timeoutMs: 30000, signal },
      )) as { authUrl?: string; verificationUrl?: string; userCode?: string };
      const url = result.authUrl ?? result.verificationUrl;
      if (!url || !/^https:\/\/(?:auth\.openai\.com|chatgpt\.com)(?:\/|$)/.test(url))
        throw new CodexSetupError(
          "This runtime does not support the requested browser/device login flow. Sign in with Codex directly on this host, then rediscover the installation.",
        );
      job.login = { url, code: result.userCode };
      this.stage(job, "Finish signing in with Codex");
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          complete,
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error("Sign-in expired. Retry signing in.")),
              10 * 60000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
      this.account = "signed_in";
    } finally {
      rpc.close();
    }
  }
}
class CodexSetupError extends Error {}
