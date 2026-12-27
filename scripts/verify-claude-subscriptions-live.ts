/** Real provider acceptance. Run in the same GUI login context as the host.
 * Does not request inference. Exercises the automatic policy
 * once only when every real account is confirmed capped, then disables it.
 * Saves the current native login; optionally enrolls a known recovery entry.
 */
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  NativeClaudeCredentialStore,
  credentialFingerprint,
  parseOAuth,
} from "../packages/daemon/src/claude-subscriptions/native-store";
import { createClaudeSubscriptionProvider } from "../packages/daemon/src/claude-subscriptions/provider";
import { ClaudeSubscriptionsService } from "../packages/daemon/src/claude-subscriptions/service";

const directory = process.env.AGENT_CANVAS_SUBSCRIPTION_VERIFY_DIR;
const hostId = process.env.AGENT_CANVAS_SUBSCRIPTION_VERIFY_HOST;
if (!directory || !hostId) throw new Error("Set verification directory and host identity.");
const store = new NativeClaudeCredentialStore({ hostId });
const provider = createClaudeSubscriptionProvider();
const service = new ClaudeSubscriptionsService({ hostId, directory, store, provider });
try {
  const before = await store.readNative();
  if (!before) throw new Error("No native Claude login.");
  let state = await service.capture("native");
  const recoveryService = process.env.AGENT_CANVAS_SUBSCRIPTION_RECOVERY_SERVICE;
  if (recoveryService) {
    // Explicit host-local migration only. No arbitrary Keychain-read API exists.
    const raw = execFileSync(
      "/usr/bin/security",
      ["find-generic-password", "-s", recoveryService, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 8_000 },
    );
    let recovered;
    try {
      recovered = parseOAuth(JSON.parse(raw).claudeAiOauth);
    } catch {
      throw new Error("The recovery login could not be parsed.");
    }
    await service.importCredential(recovered);
    state = await service.refresh();
  }
  let cappedPolicyVerified = false;
  if (state.accounts.length >= 2 && state.accounts.every((a) => a.status === "limited")) {
    await service.configure(true, 100);
    try {
      state = await service.refresh(true);
      cappedPolicyVerified = state.phase === "waiting_for_reset" && !state.lastSwitch;
    } finally {
      state = await service.configure(false, 100);
    }
  }
  const nativeChecks: {
    email: string;
    authMethod: unknown;
    apiProvider: unknown;
    subscriptionType: unknown;
  }[] = [];
  const executable = process.env.AGENT_CANVAS_SUBSCRIPTION_VERIFY_CLAUDE;
  if (executable) {
    const originalAccount = state.accounts.find((a) => a.active);
    if (!originalAccount) throw new Error("Current account was not verified.");
    const original = await store.load(originalAccount.id);
    if (!original) throw new Error("Original login was not saved.");
    // Verify the real native adapter without making an inference request.
    // Always restore the user's original account, including on verification failure.
    try {
      for (const account of state.accounts.filter((a) => !a.active)) {
        const secret = await store.load(account.id);
        if (!secret) throw new Error("Saved verification login missing.");
        await store.locked(() => store.activate(secret));
        const native = await store.readNative();
        if (!native || (await provider.identify(native)).id !== account.id)
          throw new Error("Native account switch verification failed.");
        const result = JSON.parse(
          execFileSync(executable, ["auth", "status", "--json"], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 15_000,
          }),
        );
        if (result.email !== account.email || result.authMethod !== "claude.ai")
          throw new Error("Claude Code did not recognize the native subscription login.");
        nativeChecks.push({
          email: result.email,
          authMethod: result.authMethod,
          apiProvider: result.apiProvider,
          subscriptionType: result.subscriptionType,
        });
      }
    } finally {
      await store.locked(() => store.activate(original));
    }
  }
  const after = await store.readNative();
  const evidence = {
    provider: "Anthropic Claude subscription OAuth",
    credentialStore: "macOS Keychain",
    verifiedAt: new Date().toISOString(),
    nativeLoginUnchanged: !!after && credentialFingerprint(before) === credentialFingerprint(after),
    automaticSwitchingEnabled: state.automatic,
    cappedPolicyVerified,
    nativeChecks,
    accounts: state.accounts.map((a) => ({
      id: a.id,
      email: a.email,
      active: a.active,
      status: a.status,
      windows: a.windows,
      message: a.message,
    })),
    nextResetAt: state.nextResetAt,
    state: state.phase,
    inferenceAcceptance: "Not attempted: operator reported both subscriptions limited.",
  };
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, "live-evidence.json"), JSON.stringify(evidence, null, 2) + "\n", {
    mode: 0o600,
  });
  console.log(JSON.stringify(evidence));
} catch (error) {
  // Child-process exceptions can embed command output; never print those.
  const safe =
    error instanceof Error && !("stdout" in error) && !("stderr" in error)
      ? error.message
      : "Native credential verification failed.";
  console.error(safe);
  process.exitCode = 1;
} finally {
  service.stop();
}
