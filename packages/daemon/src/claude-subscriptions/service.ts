import type {
  ClaudeSubscriptionAccount,
  ClaudeSubscriptionsState,
} from "../../../shared/src/claude-subscriptions";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { readObject, withDirectoryLock, writeObject } from "./files";
import {
  credentialFingerprint,
  type ClaudeCredentialStore,
  type ClaudeOAuth,
} from "./native-store";
import { ClaudeAccountError, type ClaudeSubscriptionProvider } from "./provider";
import { availableAccount, chooseSubscription, nextSubscriptionReset } from "./policy";

type Registry = {
  version: 1;
  automatic: boolean;
  threshold: number;
  accounts: ClaudeSubscriptionAccount[];
  activeId?: string;
  lastSwitch?: ClaudeSubscriptionsState["lastSwitch"];
};

export class ClaudeSubscriptionsService {
  private registry: Registry = { version: 1, automatic: false, threshold: 100, accounts: [] };
  private initialized?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private queue: Promise<unknown> = Promise.resolve();
  private message = "Save a subscription login on this host to begin.";
  private unavailable = false;
  private readonly path: string;
  private nativeFingerprint?: string;
  constructor(
    private readonly options: {
      hostId: string;
      directory: string;
      store: ClaudeCredentialStore;
      provider: ClaudeSubscriptionProvider;
      now?: () => number;
      assertNativeRuntime?: () => void;
      onSwitch?: (change: NonNullable<ClaudeSubscriptionsState["lastSwitch"]>) => void;
    },
  ) {
    this.path = join(options.directory, "accounts.json");
  }
  private now() {
    return (this.options.now ?? Date.now)();
  }
  private initialize() {
    return (this.initialized ??= (async () => {
      const saved = await readObject(this.path);
      if (saved) {
        if (
          saved.version !== 1 ||
          !Array.isArray(saved.accounts) ||
          typeof saved.automatic !== "boolean" ||
          typeof saved.threshold !== "number"
        )
          throw new Error(
            "Claude subscription settings are unreadable. Existing logins were left intact.",
          );
        this.registry = saved as Registry;
        // Persisted usage is historical evidence until refreshed in this process.
        this.registry.accounts.forEach((a) => {
          a.status = "unknown";
          a.active = false;
        });
        this.registry.activeId = undefined;
        if (this.registry.accounts.length)
          this.message = "Refresh usage to check the saved subscriptions on this host.";
      }
    })());
  }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      await this.initialize();
      return withDirectoryLock(`${this.path}.lock`, work);
    });
    this.queue = result.catch(() => {});
    return result;
  }
  private persist() {
    return writeObject(this.path, this.registry);
  }
  async state(): Promise<ClaudeSubscriptionsState> {
    await this.initialize();
    const accounts = this.registry.accounts.map((a) => ({
      ...a,
      active: a.id === this.registry.activeId,
    }));
    const enabled = accounts.filter((a) => a.enabled);
    const exhausted = enabled.length > 0 && enabled.every((a) => a.status === "limited");
    return structuredClone({
      protocolVersion: 1,
      hostId: this.options.hostId,
      accounts,
      automatic: this.registry.automatic,
      threshold: this.registry.threshold,
      phase: this.unavailable
        ? "unavailable"
        : exhausted
          ? "waiting_for_reset"
          : this.registry.automatic
            ? "watching"
            : "idle",
      message:
        !this.unavailable && exhausted
          ? "All enabled accounts are at a usage limit. Keeping the current login and waiting for a reset."
          : this.message,
      nextResetAt: nextSubscriptionReset(accounts, this.now()),
      lastSwitch: this.registry.lastSwitch,
    });
  }
  private account(id: string) {
    const account = this.registry.accounts.find((a) => a.id === id);
    if (!account) throw new Error("Saved Claude subscription not found.");
    return account;
  }
  private async enroll(oauth: ClaudeOAuth) {
    const profile = await this.options.provider.identify(oauth);
    const secret = { oauth, identity: profile.identity };
    await this.options.store.save(profile.id, secret);
    let account = this.registry.accounts.find((a) => a.id === profile.id);
    if (!account) {
      account = {
        id: profile.id,
        email: profile.email,
        organizationId: profile.organizationId,
        label: profile.email,
        subscriptionType: oauth.subscriptionType,
        enabled: true,
        active: false,
        status: "unknown",
        windows: [],
      };
      this.registry.accounts.push(account);
    }
    account.subscriptionType = oauth.subscriptionType;
    account.email = profile.email;
    account.status = "unknown";
    account.message = undefined;
    account.retryAt = undefined;
    return account;
  }
  private async observeNative() {
    this.options.assertNativeRuntime?.();
    let oauth = await this.options.store.readNative();
    if (!oauth) {
      this.registry.activeId = undefined;
      throw new Error("Sign in to Claude Code on this host first.");
    }
    const fingerprint = credentialFingerprint(oauth);
    if (
      fingerprint === this.nativeFingerprint &&
      this.registry.activeId &&
      oauth.expiresAt > this.now() + 120_000
    )
      return;
    // Re-read under Claude's locks so a token refresh cannot race enrollment.
    await this.options.store.locked(async () => {
      oauth = await this.options.store.readNative();
      if (!oauth) throw new Error("Claude's native login changed. Refresh and retry.");
      // Recover expired native credentials only when their owner was previously
      // verified; never attach credentials to ~/.claude.json's possibly stale email.
      if (oauth.expiresAt <= this.now() + 120_000) {
        const saved = await Promise.all(
          this.registry.accounts.map(async (a) => ({
            account: a,
            secret: await this.options.store.load(a.id),
          })),
        );
        const match = saved.find(
          (s) =>
            s.secret &&
            (credentialFingerprint(s.secret.oauth) === credentialFingerprint(oauth!) ||
              s.secret.predecessorFingerprint === credentialFingerprint(oauth!) ||
              s.secret.oauth.refreshToken === oauth!.refreshToken),
        );
        if (!match?.secret)
          throw new ClaudeAccountError(
            "login_required",
            "The native Claude login expired before it was saved. Sign in again, then save it.",
          );
        const predecessorFingerprint = credentialFingerprint(oauth);
        oauth =
          match.secret.predecessorFingerprint === predecessorFingerprint &&
          match.secret.oauth.expiresAt > this.now() + 120_000
            ? match.secret.oauth
            : await this.options.provider.refresh(oauth);
        const renewed = { ...match.secret, oauth, predecessorFingerprint };
        // Always persist a successor immediately: refresh tokens are single-use.
        await this.options.store.save(match.account.id, renewed);
        await this.options.store.activate(renewed);
      }
      const account = await this.enroll(oauth);
      this.registry.activeId = account.id;
      this.nativeFingerprint = credentialFingerprint(oauth);
      this.registry.accounts.forEach((a) => {
        a.active = a.id === account.id;
      });
    });
  }
  async capture(source: "native" | "ssh") {
    return this.serial(async () => {
      this.options.assertNativeRuntime?.();
      const incoming = source === "ssh" ? await this.options.store.readSsh() : undefined;
      if (source === "ssh") {
        if (!incoming)
          throw new Error("No separate SSH login was found. Sign in on the selected host first.");
        if (incoming.expiresAt <= this.now())
          throw new Error("The SSH login has expired. Sign in again before importing it.");
      }
      const before = incoming ? await this.options.store.readNative() : undefined;
      let preservedUnidentified = false;
      try {
        await this.observeNative();
      } catch (error) {
        if (
          !incoming ||
          !before ||
          !(error instanceof ClaudeAccountError) ||
          error.kind !== "login_required"
        )
          throw error;
        // A fresh SSH login must be able to replace an expired desktop login,
        // even on first enrollment. Preserve the old OAuth encrypted, but never
        // claim its cached config email identifies a verified saved account.
        await this.options.store.locked(async () => {
          const current = await this.options.store.readNative();
          if (!current || credentialFingerprint(current) !== credentialFingerprint(before))
            throw new Error("Claude's login changed. Refresh accounts before importing again.");
          const recoveryId = createHash("sha256")
            .update(`unverified:${credentialFingerprint(current)}`)
            .digest("hex")
            .slice(0, 32);
          await this.options.store.save(recoveryId, {
            oauth: current,
            identity: { recoveryOnly: true },
          });
          this.nativeFingerprint = credentialFingerprint(current);
          this.registry.activeId = undefined;
          preservedUnidentified = true;
        });
      }
      if (incoming) {
        const account = await this.enroll(incoming);
        await this.activate(account.id, "ssh_login", false);
      }
      this.message = preservedUnidentified
        ? "SSH login imported. The expired desktop login was backed up privately; sign in again to add it as a verified account."
        : "Subscription saved. Credentials stay on this host.";
      this.unavailable = false;
      await this.refreshAccounts();
      await this.persist();
      return this.state();
    });
  }
  /** Host-local migration hook; deliberately not exposed as an HTTP operation. */
  async importCredential(oauth: ClaudeOAuth) {
    return this.serial(async () => {
      await this.enroll(oauth);
      await this.persist();
      return this.state();
    });
  }
  private async refreshAccounts() {
    for (const account of this.registry.accounts) {
      if (account.retryAt && Date.parse(account.retryAt) > this.now()) continue;
      try {
        let secret = await this.options.store.load(account.id);
        if (!secret)
          throw new ClaudeAccountError(
            "login_required",
            "This saved login is missing. Sign in again and save it.",
          );
        if (secret.oauth.expiresAt <= this.now() + 120_000) {
          const refresh = async () => {
            if (account.id === this.registry.activeId) {
              const latest = await this.options.store.readNative();
              if (!latest || credentialFingerprint(latest) !== credentialFingerprint(secret!.oauth))
                throw new ClaudeAccountError(
                  "unavailable",
                  "Claude refreshed its login. Checking again shortly.",
                );
            }
            secret = {
              ...secret!,
              predecessorFingerprint: credentialFingerprint(secret!.oauth),
              oauth: await this.options.provider.refresh(secret!.oauth),
            };
            await this.options.store.save(account.id, secret);
            if (account.id === this.registry.activeId) {
              await this.options.store.activate(secret);
              this.nativeFingerprint = credentialFingerprint(secret.oauth);
            }
          };
          if (account.id === this.registry.activeId) await this.options.store.locked(refresh);
          else await refresh();
        }
        account.windows = await this.options.provider.usage(secret.oauth);
        account.checkedAt = new Date(this.now()).toISOString();
        account.status = account.windows.some((w) => w.usedPercent >= 100) ? "limited" : "ready";
        account.message = undefined;
        account.retryAt = undefined;
      } catch (error) {
        account.status =
          error instanceof ClaudeAccountError && error.kind === "login_required"
            ? "login_required"
            : "unknown";
        account.message =
          error instanceof Error ? error.message : "Could not check this Claude account.";
        account.retryAt = new Date(
          error instanceof ClaudeAccountError && error.retryAt
            ? Math.max(error.retryAt, this.now() + 60_000)
            : this.now() + (account.status === "login_required" ? 15 * 60_000 : 120_000),
        ).toISOString();
      }
    }
  }
  private async activate(
    id: string,
    reason: NonNullable<ClaudeSubscriptionsState["lastSwitch"]>["reason"],
    requireQuota = true,
  ) {
    this.options.assertNativeRuntime?.();
    const target = this.account(id);
    if (
      requireQuota &&
      !availableAccount(target, this.now(), reason === "limit" ? this.registry.threshold : 100)
    )
      throw new Error(
        "This account has no verified available quota. Refresh usage or wait for its reset.",
      );
    const secret = await this.options.store.load(id);
    if (!secret) throw new Error("This saved Claude login is missing.");
    await this.options.store.locked(async () => {
      const current = await this.options.store.readNative();
      if (!current || credentialFingerprint(current) !== this.nativeFingerprint)
        throw new Error(
          "Claude's login changed during the switch. Refresh accounts and try again.",
        );
      if (this.registry.activeId) {
        const prior = await this.options.store.load(this.registry.activeId);
        if (prior)
          await this.options.store.save(this.registry.activeId, { ...prior, oauth: current });
      }
      await this.options.store.activate(secret);
      const observed = await this.options.store.readNative();
      if (!observed || credentialFingerprint(observed) !== credentialFingerprint(secret.oauth))
        throw new Error("Could not verify the new native Claude login.");
      this.nativeFingerprint = credentialFingerprint(observed);
    });
    const from = this.registry.activeId;
    this.registry.activeId = id;
    this.registry.accounts.forEach((a) => {
      a.active = a.id === id;
    });
    this.registry.lastSwitch = { at: new Date(this.now()).toISOString(), from, to: id, reason };
    this.message = `Claude's native login is now ${target.email}. Existing sessions may need to reconnect before using it.`;
    await this.persist();
    this.options.onSwitch?.(this.registry.lastSwitch);
  }
  async refresh(rotate = false) {
    return this.serial(async () => {
      try {
        await this.observeNative();
        this.unavailable = false;
        await this.refreshAccounts();
        const target =
          this.registry.automatic && rotate
            ? chooseSubscription(this.registry.accounts, this.now(), this.registry.threshold)
            : undefined;
        const cooldown =
          this.registry.lastSwitch && this.now() - Date.parse(this.registry.lastSwitch.at) < 60_000;
        if (target && !cooldown) await this.activate(target, "limit");
        else
          this.message = this.registry.automatic
            ? "Automatic switching checks both usage windows every minute."
            : "Select an account or enable automatic switching.";
      } catch (error) {
        this.unavailable = true;
        this.message =
          error instanceof Error ? error.message : "Claude account management is unavailable.";
      }
      await this.persist();
      return this.state();
    });
  }
  async switchAccount(id: string) {
    return this.serial(async () => {
      await this.observeNative();
      await this.refreshAccounts();
      await this.activate(id, "manual");
      return this.state();
    });
  }
  async configure(automatic: boolean, threshold: number) {
    if (!Number.isInteger(threshold) || threshold < 80 || threshold > 100)
      throw new Error("Switching threshold must be between 80 and 100 percent.");
    return this.serial(async () => {
      this.registry.automatic = automatic;
      this.registry.threshold = threshold;
      await this.persist();
      return this.state();
    });
  }
  async setEnabled(id: string, enabled: boolean) {
    return this.serial(async () => {
      this.account(id).enabled = enabled;
      await this.persist();
      return this.state();
    });
  }
  async remove(id: string) {
    return this.serial(async () => {
      await this.observeNative();
      if (id === this.registry.activeId)
        throw new Error("Switch to another account before removing the active saved login.");
      this.account(id);
      await this.options.store.remove(id);
      this.registry.accounts = this.registry.accounts.filter((a) => a.id !== id);
      await this.persist();
      return this.state();
    });
  }
  start() {
    if (this.timer) return;
    const tick = async () => {
      await this.initialize();
      if (this.registry.automatic) await this.refresh(true);
    };
    this.timer = setInterval(() => {
      void tick().catch(() => {});
    }, 60_000);
    this.timer.unref();
    void tick().catch(() => {});
  }
  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
