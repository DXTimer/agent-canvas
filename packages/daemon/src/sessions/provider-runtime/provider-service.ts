import {
  assertContinuationIdentity,
  continuationBinding,
  providerContinuationReason,
} from "./provider-continuation";
import {
  assertClaudeProfileContinuation,
  ProviderContinuationError,
  type ClaudeContinuationIdentities,
} from "./claude/claude-profile-continuation";
import { assertClaudeRuntimeIdentity, claudeBindingIdentity } from "./claude/claude-profile-config";
import type {
  ApprovalAdapterResult,
  ApprovalOccurrence,
  FilesystemContextRecord,
  ForkSessionRequest,
  ProviderInstanceRecord,
  ProviderRuntime,
  ProviderSessionBinding,
  RuntimeAdapter,
  RuntimeEvent,
  SessionIdentity,
  SessionRecord,
  SessionStatus,
  StartSessionInput,
  StartSessionRequest,
  PendingProviderRequest,
  ProviderResponseReceipt,
  ClaudeRuntimeIdentity,
  ProviderContinuationRequest,
  ProviderRuntimeGenerationExpectation,
} from "@agent-canvas/shared";
import { randomUUID } from "node:crypto";
import {
  defaultInstanceIdForDriver,
  runtimeModesForTransport,
  sessionRuntimeMode,
  defaultNewSessionInstanceIdForKind,
  isValidTransportForKind,
  validTransportsForKind,
} from "@agent-canvas/shared";
import { httpError } from "../../http";
import {
  assertProviderLaunchExpectation,
  providerInstanceConfigDigest,
  type ProviderLaunchExpectation,
} from "./provider-launch-expectation";

/**
 * Persistence port for provider session bindings. The daemon backs this with
 * the `provider_session_bindings` table; tests can pass an in-memory shim or
 * omit it entirely (bindings then live only in memory).
 */
export type ProviderBindingStore = {
  load(): ProviderSessionBinding[];
  save(binding: ProviderSessionBinding): void;
  updateStatus(sessionId: string, status: SessionStatus): void;
  remove(sessionId: string): void;
};

/** Pending request routing needs identity, not a session's observation history. */
export type ProviderHumanRequestSession = Pick<
  SessionRecord,
  "id" | "hostId" | "runtimeAdapter" | "adapterSessionId" | "status"
>;

export type ProviderServiceOptions = {
  resolveClaudeContinuationIdentity?: (
    instance: ProviderInstanceRecord,
    session: SessionRecord,
    context: FilesystemContextRecord,
  ) => ClaudeRuntimeIdentity;
  getCurrentSession?: (id: string) => SessionRecord | undefined;
  continuationTimeoutMs?: number;
  now?: () => string;
  /** Notify observers after a cross-profile binding has committed. */
  onBindingPromoted?: (binding: ProviderSessionBinding) => void | Promise<void>;
  /** Shares conversation admission serialization for a native profile switch. */
  withContinuationLock?: <T>(session: SessionRecord, action: () => Promise<T>) => Promise<T>;
  /** Re-materialize private credentials using the destination profile before its process starts. */
  prepareContinuation?: (session: SessionRecord, target: ProviderInstanceRecord) => Promise<void>;
  beforeInput?: (
    session: SessionRecord,
    context?: FilesystemContextRecord,
    inputAuthority?: object,
  ) => void;
  /** Fallback for isolated ports without a persisted profile catalog. */
  defaultProvider: ProviderRuntime;
  /** Optional per-adapter provider overrides. */
  providers?: Partial<Record<RuntimeAdapter, ProviderRuntime>>;
  /** Providers keyed by provider-instance id — the primary routing registry. */
  providersByInstanceId?: Map<string, ProviderRuntime>;
  /** Optional persistence for session bindings (start/fork/status/delete). */
  bindingStore?: ProviderBindingStore;
  /**
   * Resolve a persisted `ProviderInstanceRecord` by id. Injected so the service
   * can route to instances created AT RUNTIME (via the CRUD routes) that were
   * absent when the static `providersByInstanceId` registry was built. Re-query
   * the DB on each call so a just-created instance is found — this is what makes
   * "create instance -> a session bound to it routes correctly" work with NO
   * daemon restart.
   */
  lookupProviderInstance?: (instanceId: string) => ProviderInstanceRecord | undefined;
  /**
   * Construct the provider for a persisted instance record. Paired with
   * `lookupProviderInstance` to lazily register (and cache + subscribe) a
   * runtime-created instance's provider on first route.
   */
  buildProvider?: (instance: ProviderInstanceRecord) => ProviderRuntime;
};

export type ProviderService = {
  continuationReason(
    session: SessionRecord,
    context: FilesystemContextRecord,
    target: ProviderInstanceRecord,
  ): string | undefined;
  continueProfile(
    session: SessionRecord,
    context: FilesystemContextRecord,
    request: ProviderContinuationRequest,
    signal?: AbortSignal,
  ): ProviderSessionBinding | Promise<ProviderSessionBinding>;
  start(
    session: SessionRecord,
    context: FilesystemContextRecord,
    request: StartSessionRequest,
    providerLaunchExpectation?: ProviderLaunchExpectation,
    inputAuthority?: object,
  ): ProviderSessionBinding;
  followUp(session: SessionRecord, text: string): void;
  resume(
    session: SessionRecord,
    context: FilesystemContextRecord,
    providerInstanceId?: string,
    inputAuthority?: object,
  ): ProviderSessionBinding | Promise<ProviderSessionBinding>;
  stop(session: SessionRecord): Promise<void>;
  fork(
    parentSession: SessionRecord,
    childSession: SessionRecord,
    context: FilesystemContextRecord,
    request: ForkSessionRequest,
  ): ProviderSessionBinding | undefined;
  /** Structured provider ops (gated by capabilities on the provider itself). */
  interrupt(session: SessionRecord): void;
  respondToApproval(
    session: SessionRecord,
    requestId: string,
    decision: "allow" | "deny",
    note?: string,
    occurrence?: ApprovalOccurrence,
    choiceId?: string,
  ): ApprovalAdapterResult | Promise<ApprovalAdapterResult>;
  respondToUserInput(session: SessionRecord, requestId: string, text: string): Promise<void>;
  listPendingHumanRequests(session: ProviderHumanRequestSession): PendingProviderRequest[];
  renameSession(session: SessionRecord, title: string): Promise<void>;
  synthesizeSessionIdentity(
    request: StartSessionRequest,
    context: FilesystemContextRecord,
    signal?: AbortSignal,
  ): Promise<SessionIdentity | undefined>;
  getBinding(sessionId: string): ProviderSessionBinding | undefined;
  persistRuntimeBinding(
    binding: ProviderSessionBinding,
    expected?: ProviderRuntimeGenerationExpectation,
  ): void;
  /** Sync a binding's status to a session-status transition (no-op if unbound). */
  updateBindingStatus(sessionId: string, status: SessionStatus): void;
  /** Drop a binding entirely (on session delete). */
  forgetBinding(sessionId: string): void;
  onEvent(cb: (event: RuntimeEvent) => void): () => void;
  providerFor(session: SessionRecord): ProviderRuntime;
  /**
   * Drop a runtime instance's cached provider from the registry. Called after a
   * CRUD update (so the next route rebuilds it from fresh config) or delete (so
   * the id stops resolving — a subsequent start with it is rejected). Existing
   * provider objects retain subscriptions for their active sessions.
   */
  forgetProviderInstance(instanceId: string): void;
};

/**
 * The single entry point for agent-lifecycle ops. It owns provider routing, the
 * session -> binding registry, and event fan-out. Every lifecycle op
 * (start/followUp/stop/fork) and every structured op
 * (interrupt/respondToApproval/respondToUserInput) resolves the provider via
 * `providerFor(session)` and its binding via the registry, so the daemon never
 * calls the underlying dispatch directly. Each registered instance owns its
 * actual transport and configuration.
 */
export function createProviderService({
  defaultProvider,
  providers,
  providersByInstanceId,
  bindingStore,
  lookupProviderInstance,
  buildProvider,
  beforeInput,
  withContinuationLock,
  prepareContinuation,
  resolveClaudeContinuationIdentity,
  getCurrentSession,
  continuationTimeoutMs = 60_000,
  now = () => new Date().toISOString(),
  onBindingPromoted,
}: ProviderServiceOptions): ProviderService {
  const registry = new Map<RuntimeAdapter, ProviderRuntime>();
  if (providers) {
    for (const [adapter, provider] of Object.entries(providers)) {
      if (provider) registry.set(adapter as RuntimeAdapter, provider);
    }
  }
  const byInstance = providersByInstanceId ?? new Map<string, ProviderRuntime>();
  // Isolated callers still have one known profile. Register its actual ID so
  // a synthesized binding remains routable without an arbitrary fallback.
  if (!lookupProviderInstance && !byInstance.has(defaultProvider.instance.id))
    byInstance.set(defaultProvider.instance.id, defaultProvider);

  const bindings = new Map<string, ProviderSessionBinding>();
  // Hydrate persisted bindings so a restarted daemon routes recovered sessions
  // by their previously-bound instance.
  if (bindingStore) {
    for (const binding of bindingStore.load()) bindings.set(binding.sessionId, binding);
  }
  const subscribers = new Set<(event: RuntimeEvent) => void>();
  const submittedHumanResponses = new Map<
    string,
    Map<
      string,
      {
        receipt: ProviderResponseReceipt;
        event: PendingProviderRequest["event"];
      }
    >
  >();
  type PendingHumanRequest = {
    token: string;
    event: PendingProviderRequest["event"];
    acknowledgedAt?: string;
  };
  const pendingHumanRequests = new Map<string, Map<string, PendingHumanRequest>>();
  const suppressedSources = new Map<string, Set<ProviderRuntime>>();
  const transitions = new Map<
    string,
    {
      target: ProviderRuntime;
      events: RuntimeEvent[];
      cancelled: boolean;
      cancel: () => void;
      finished: Promise<void>;
    }
  >();
  const assertNotTransitioning = (id: string) => {
    if (transitions.has(id))
      throw new ProviderContinuationError("busy", "Provider continuation is in progress.");
  };

  // Fan out each distinct provider's events to the service's own subscribers.
  // Subscribing is idempotent per object identity, so a provider registered
  // under several instance ids — or lazily rebuilt later — is subscribed exactly
  // once (no duplicate fan-out).
  const subscribedProviders = new Set<ProviderRuntime>();
  const publishEvent = (event: RuntimeEvent): void => {
    if (event.type === "notice" && event.resolvedProviderRequestId) {
      const pending = pendingHumanRequests.get(event.sessionId);
      const resolved = pending?.get(event.resolvedProviderRequestId);
      if (resolved?.event.providerInstanceId === event.providerInstanceId) {
        resolved.acknowledgedAt = event.timestamp;
        pending?.delete(event.resolvedProviderRequestId);
      }
      const submitted = submittedHumanResponses
        .get(event.sessionId)
        ?.get(event.resolvedProviderRequestId);
      if (submitted && submitted.receipt.target.providerInstanceId === event.providerInstanceId) {
        submittedHumanResponses.get(event.sessionId)?.delete(event.resolvedProviderRequestId);
        event = {
          ...event,
          providerResponse: {
            ...submitted.receipt,
            delivery: "acknowledged",
            timestamp: event.timestamp,
          },
        };
      }
    }
    if (event.type === "approval_request" || event.type === "user_input_request") {
      const pending = pendingHumanRequests.get(event.sessionId) ?? new Map();
      pending.set(event.requestId, { token: randomUUID(), event });
      pendingHumanRequests.set(event.sessionId, pending);
    }
    if (
      event.type === "turn_finished" ||
      (event.type === "error" && event.fatal) ||
      (event.type === "session_status" &&
        ["stopping", "stopped", "failed", "finished"].includes(event.status))
    ) {
      // A child's turn boundary cannot cancel a parent's request, nor can a
      // parent completion answer an independently running child's question.
      // Only a root connection terminal event invalidates every native request.
      const closesRequest = (request: PendingProviderRequest["event"]) => {
        if (event.type === "turn_finished") return false;
        if (request.providerInstanceId !== event.providerInstanceId) return false;
        if (!event.parentThreadId) return true;
        if (event.parentThreadId && !event.threadId) return false;
        if (request.threadId && event.threadId) {
          if (request.threadId !== event.threadId) return false;
        } else if (event.parentThreadId || request.parentThreadId) return false;
        return !request.turnId || !event.turnId || request.turnId === event.turnId;
      };
      const pending = pendingHumanRequests.get(event.sessionId);
      for (const [id, request] of pending ?? [])
        if (closesRequest(request.event)) pending?.delete(id);
      if (!pending?.size) pendingHumanRequests.delete(event.sessionId);
      const submitted = submittedHumanResponses.get(event.sessionId);
      for (const [id, request] of submitted ?? [])
        if (closesRequest(request.event)) submitted?.delete(id);
      if (!submitted?.size) submittedHumanResponses.delete(event.sessionId);
    }
    for (const cb of subscribers) cb(event);
  };
  const subscribeProvider = (provider: ProviderRuntime): void => {
    if (subscribedProviders.has(provider)) return;
    subscribedProviders.add(provider);
    provider.onEvent((event) => {
      if (suppressedSources.get(event.sessionId)?.has(provider)) return;
      const transition = transitions.get(event.sessionId);
      if (transition) {
        if (transition.target === provider) {
          if (transition.events.length >= 1024) transition.cancel();
          else transition.events.push(event);
        }
        return;
      }
      const identity = bindings.get(event.sessionId)?.runtimePayload?.claudeRuntime;
      const generation =
        identity?.transport === "claude-sdk" ? identity.runtimeGenerationId : undefined;
      if (generation && event.runtimeGenerationId !== generation) return;
      publishEvent(event);
    });
  };
  subscribeProvider(defaultProvider);
  for (const provider of registry.values()) subscribeProvider(provider);
  for (const provider of byInstance.values()) subscribeProvider(provider);

  // Resolve the provider for an instance id: from the static registry, else
  // lazily from a persisted record (built, cached, subscribed) so a
  // runtime-created instance routes with no restart. Returns undefined for a
  // genuinely unknown id (neither registered nor persisted).
  const resolveProvider = (instanceId: string): ProviderRuntime | undefined => {
    const cached = byInstance.get(instanceId);
    if (cached) {
      // Workspace discovery can populate the shared cache after service startup.
      // Subscribe before the first lifecycle call emits any native events.
      subscribeProvider(cached);
      return cached;
    }
    if (!lookupProviderInstance || !buildProvider) return undefined;
    const record = lookupProviderInstance(instanceId);
    if (!record) return undefined;
    if (!isValidTransportForKind(record.kind, record.transport))
      throw httpError(
        400,
        `Unsupported provider transport ${record.transport} for ${record.kind}.`,
      );
    const built = buildProvider(record);
    byInstance.set(instanceId, built);
    subscribeProvider(built);
    return built;
  };

  // Route by the session's persisted binding.providerInstanceId -> instance ->
  // provider, falling back to the default-instance id for the session's adapter
  // kind (covers sessions with no binding yet, e.g. pre-existing rows).
  const providerFor = (session: Pick<SessionRecord, "id" | "runtimeAdapter">): ProviderRuntime => {
    assertNotTransitioning(session.id);
    if (!validTransportsForKind(session.runtimeAdapter).length)
      throw httpError(400, `Runtime provider ${session.runtimeAdapter} is no longer supported.`);
    const boundInstanceId = bindings.get(session.id)?.providerInstanceId;
    const instanceId = boundInstanceId ?? defaultInstanceIdForDriver(session.runtimeAdapter);
    const registered = registry.get(session.runtimeAdapter);
    const provider =
      resolveProvider(instanceId) ??
      (registered?.instance.id === instanceId ? registered : undefined);
    if (provider) return provider;
    if (boundInstanceId || lookupProviderInstance)
      throw httpError(400, `Unknown or unavailable provider instance: ${instanceId}`);
    return defaultProvider;
  };

  const providerForRequest = (request: StartSessionRequest): ProviderRuntime => {
    const instanceId =
      request.providerInstanceId ?? defaultNewSessionInstanceIdForKind(request.runtimeAdapter);
    const registered = registry.get(request.runtimeAdapter);
    const provider =
      resolveProvider(instanceId) ??
      (registered?.instance.id === instanceId ? registered : undefined);
    if (provider) return provider;
    if (request.providerInstanceId || lookupProviderInstance)
      throw httpError(400, `Unknown or unavailable provider instance: ${instanceId}`);
    return defaultProvider;
  };

  const forgetProviderInstance = (instanceId: string): void => {
    byInstance.delete(instanceId);
  };

  const persistBinding = (binding: ProviderSessionBinding): void => {
    bindingStore?.save(binding);
    bindings.set(binding.sessionId, binding);
  };

  // Returns the session's binding, creating, registering, and persisting one if
  // absent so no routed op is ever left without a binding.
  const bindingForSession = (session: SessionRecord): ProviderSessionBinding => {
    const existing = bindings.get(session.id);
    if (existing) return existing;
    const created: ProviderSessionBinding = {
      sessionId: session.id,
      providerInstanceId: providerFor(session).instance.id,
      adapterSessionId: session.adapterSessionId,
      status: session.status,
    };
    persistBinding(created);
    return created;
  };

  const updateBindingStatus = (sessionId: string, status: SessionStatus): void => {
    const existing = bindings.get(sessionId);
    if (!existing) return;
    bindings.set(sessionId, { ...existing, status });
    bindingStore?.updateStatus(sessionId, status);
  };

  const forgetBinding = (sessionId: string): void => {
    bindings.delete(sessionId);
    bindingStore?.remove(sessionId);
  };

  const start = (
    session: SessionRecord,
    context: FilesystemContextRecord,
    request: StartSessionRequest,
    providerLaunchExpectation?: ProviderLaunchExpectation,
    inputAuthority?: object,
  ): ProviderSessionBinding => {
    assertNotTransitioning(session.id);
    if (inputAuthority && (request.prompt !== "" || request.initialInput))
      throw new Error("Source rollback authority permits only an empty-input runtime resume.");
    if (session.launchOptions?.libraryOverlayError)
      throw new Error(session.launchOptions.libraryOverlayError);
    beforeInput?.(session, context, inputAuthority);
    // Honor an explicit provider-instance selection on FIRST start: stamp and
    // persist the binding up front so `providerFor` (and every later op:
    // followUp/stop/interrupt/approvals) routes to the chosen instance, not just
    // the adapter default. Reject an unknown id rather than silently mis-routing
    // to the default provider.
    let selectedProvider: ProviderRuntime | undefined;
    if (request.providerInstanceId) {
      // resolveProvider accepts both statically-registered ids and runtime-created
      // ones (looked up + built lazily); a truly unknown id resolves to undefined
      // and is rejected rather than silently mis-routed to the default.
      selectedProvider = resolveProvider(request.providerInstanceId);
      if (!selectedProvider) {
        throw httpError(400, `Unknown provider instance: ${request.providerInstanceId}`);
      }
    } else {
      selectedProvider = providerForRequest(request);
    }
    const currentInstance =
      lookupProviderInstance?.(selectedProvider.instance.id) ?? selectedProvider.instance;
    if (
      currentInstance.kind !== request.runtimeAdapter ||
      !isValidTransportForKind(request.runtimeAdapter, currentInstance.transport)
    )
      throw httpError(
        400,
        `Unsupported provider transport ${currentInstance.transport} for ${request.runtimeAdapter}.`,
      );
    if (!currentInstance.enabled)
      throw new Error(`Provider instance is disabled: ${currentInstance.id}`);
    assertProviderLaunchExpectation(currentInstance, providerLaunchExpectation);
    const effectiveMode = sessionRuntimeMode(session.launchOptions);
    if (!runtimeModesForTransport(selectedProvider.instance.transport).includes(effectiveMode)) {
      throw new Error(
        `Runtime mode '${effectiveMode}' is not supported by transport '${selectedProvider.instance.transport}'.`,
      );
    }
    persistBinding({
      sessionId: session.id,
      providerInstanceId: currentInstance.id,
      adapterSessionId: session.adapterSessionId,
      status: session.status,
    });
    suppressedSources.get(session.id)?.delete(selectedProvider);
    const binding = continuationBinding(
      selectedProvider.startSession({ session, context, request }),
      currentInstance,
    );
    persistBinding(binding);
    return binding;
  };

  const followUp = (session: SessionRecord, text: string): void => {
    if (session.launchOptions?.libraryOverlayError)
      throw new Error(session.launchOptions.libraryOverlayError);
    assertNotTransitioning(session.id);
    beforeInput?.(session);
    providerFor(session).sendTurn(bindingForSession(session), text);
  };

  const continuationIdentities = (
    source: ProviderInstanceRecord,
    target: ProviderInstanceRecord,
    session: SessionRecord,
    context: FilesystemContextRecord,
  ): ClaudeContinuationIdentities | undefined => {
    if (source.kind !== "claude-code") return undefined;
    if (!resolveClaudeContinuationIdentity)
      throw new ProviderContinuationError(
        "unsupported",
        "Claude continuation resolution is unavailable on this host.",
      );
    if (session.hostId !== source.hostId || context.hostId !== source.hostId)
      throw new ProviderContinuationError(
        "incompatible",
        "The session, workspace, and profile must belong to the same host.",
      );
    try {
      return {
        source: resolveClaudeContinuationIdentity(source, session, context),
        target: resolveClaudeContinuationIdentity(target, session, context),
      };
    } catch (cause) {
      if (cause instanceof ProviderContinuationError) throw cause;
      throw new ProviderContinuationError(
        "invalid_configuration",
        "Review the Claude profile and workspace configuration before continuing.",
        cause,
      );
    }
  };
  const continuationReason = (
    session: SessionRecord,
    context: FilesystemContextRecord,
    target: ProviderInstanceRecord,
  ): string | undefined => {
    if (transitions.has(session.id)) return "Provider continuation is in progress.";
    try {
      const source = providerFor(session).instance;
      return providerContinuationReason(
        lookupProviderInstance?.(source.id) ?? source,
        target,
        bindings.get(session.id),
        continuationIdentities(source, target, session, context),
      );
    } catch (error) {
      return error instanceof ProviderContinuationError
        ? error.message
        : "Provider continuation configuration is unavailable.";
    }
  };

  const resume = (
    session: SessionRecord,
    context: FilesystemContextRecord,
    providerInstanceId?: string,
    inputAuthority?: object,
    expected?: ProviderContinuationRequest,
    signal?: AbortSignal,
  ): ProviderSessionBinding | Promise<ProviderSessionBinding> => {
    if (session.launchOptions?.libraryOverlayError)
      throw new Error(session.launchOptions.libraryOverlayError);
    assertNotTransitioning(session.id);
    beforeInput?.(session, context, inputAuthority);
    const source = providerFor(session);
    const provider = providerInstanceId ? resolveProvider(providerInstanceId) : source;
    if (!provider) throw new Error(`Unknown provider instance: ${providerInstanceId}`);
    const target = lookupProviderInstance?.(provider.instance.id) ?? provider.instance;
    if (
      providerInstanceConfigDigest(target) !== providerInstanceConfigDigest(provider.instance) ||
      target.transport !== provider.instance.transport
    )
      throw new Error("Provider configuration changed; refresh its runtime before continuing.");
    if (!target.enabled) throw new Error(`Provider instance is disabled: ${target.id}`);
    if (target.kind !== session.runtimeAdapter)
      throw new Error("Provider kind cannot resume this session.");
    const oldBinding = bindings.get(session.id);
    const switching = Boolean(oldBinding && oldBinding.providerInstanceId !== target.id);
    if (expected) {
      if (!oldBinding)
        throw new ProviderContinuationError("identity_changed", "Session has no provider binding.");
      try {
        assertContinuationIdentity(session, oldBinding, expected);
      } catch (cause) {
        throw new ProviderContinuationError(
          "identity_changed",
          "The active provider or native session changed. Refresh before continuing.",
          cause,
        );
      }
      if (!switching) return oldBinding;
    }
    if (switching && oldBinding) {
      if (session.externalClaudeBackground)
        throw new ProviderContinuationError(
          "unsupported",
          "An attached Claude background session must keep its native terminal transport.",
        );
      const sourceInstance = lookupProviderInstance?.(source.instance.id) ?? source.instance;
      const sourceDigest = providerInstanceConfigDigest(sourceInstance);
      const targetDigest = providerInstanceConfigDigest(target);
      const nativeId = session.adapterSessionId;
      if (!nativeId || oldBinding.adapterSessionId !== nativeId)
        throw new ProviderContinuationError(
          "identity_changed",
          "The session has no consistent recorded native identity.",
        );
      const admitted = continuationIdentities(sourceInstance, target, session, context);
      if (admitted) assertClaudeProfileContinuation(sourceInstance, target, oldBinding, admitted);
      const reason = providerContinuationReason(sourceInstance, target, oldBinding, admitted);
      if (reason) throw new ProviderContinuationError("incompatible", reason);
      if (admitted ? !provider.confirmNativeResume : !provider.discoverCatalog)
        throw new ProviderContinuationError(
          "unsupported",
          "The target provider cannot confirm native readiness.",
        );
      if (!withContinuationLock)
        throw new ProviderContinuationError(
          "unsupported",
          "Provider continuation admission is unavailable.",
        );
      const checkAdmission = () => {
        if (signal?.aborted)
          throw new ProviderContinuationError("cancelled", "Provider continuation was cancelled.");
        beforeInput?.(session, context);
        const current = getCurrentSession ? getCurrentSession(session.id) : session;
        const binding = bindings.get(session.id);
        if (
          !current ||
          !binding ||
          current.hostId !== sourceInstance.hostId ||
          current.contextId !== context.id ||
          current.runtimeAdapter !== sourceInstance.kind ||
          current.status === "archived" ||
          current.externalClaudeBackground ||
          current.adapterSessionId !== nativeId ||
          binding.providerInstanceId !== oldBinding.providerInstanceId ||
          binding.adapterSessionId !== nativeId ||
          binding.runtimePayload?.claudeRuntime?.runtimeGenerationId !==
            oldBinding.runtimePayload?.claudeRuntime?.runtimeGenerationId
        )
          throw new ProviderContinuationError(
            "identity_changed",
            "The source binding or native session changed before continuation completed.",
          );
        if (expected) {
          try {
            assertContinuationIdentity(current, binding, expected);
          } catch (cause) {
            throw new ProviderContinuationError(
              "identity_changed",
              "The active provider or native session changed. Refresh before continuing.",
              cause,
            );
          }
        }
        const latestSource = lookupProviderInstance
          ? lookupProviderInstance(sourceInstance.id)
          : sourceInstance;
        const latestTarget = lookupProviderInstance ? lookupProviderInstance(target.id) : target;
        if (
          !latestSource ||
          !latestTarget ||
          !latestTarget.enabled ||
          providerInstanceConfigDigest(latestSource) !== sourceDigest ||
          providerInstanceConfigDigest(latestTarget) !== targetDigest
        )
          throw new ProviderContinuationError(
            "identity_changed",
            "Source or target provider configuration changed during continuation.",
          );
        const identities = continuationIdentities(latestSource, latestTarget, current, context);
        const reason = providerContinuationReason(
          latestSource,
          latestTarget,
          oldBinding,
          identities,
        );
        if (reason) throw new ProviderContinuationError("identity_changed", reason);
        if (admitted && identities) {
          // Re-resolve effective environment and directory after every await.
          assertClaudeProfileContinuation(latestSource, latestTarget, oldBinding, identities);
          if (
            JSON.stringify({ ...identities.target, runtimeGenerationId: undefined }) !==
            JSON.stringify({ ...admitted.target, runtimeGenerationId: undefined })
          )
            throw new ProviderContinuationError(
              "identity_changed",
              "The destination Claude runtime changed during continuation.",
            );
        }
        if (
          pendingHumanRequests.get(session.id)?.size ||
          submittedHumanResponses.get(session.id)?.size
        )
          throw new ProviderContinuationError(
            "busy",
            "Resolve pending provider input before changing profiles.",
          );
      };
      return withContinuationLock(session, async () => {
        if (session.launchOptions?.libraryOverlayError)
          throw new ProviderContinuationError(
            "invalid_configuration",
            "The session library configuration is unavailable.",
          );
        assertNotTransitioning(session.id);
        checkAdmission();
        const suppressed = suppressedSources.get(session.id) ?? new Set<ProviderRuntime>();
        suppressed.add(source);
        suppressedSources.set(session.id, suppressed);
        let cancel!: () => void;
        let finish!: () => void;
        const cancelled = new Promise<never>((_resolve, reject) => {
          cancel = () =>
            reject(
              new ProviderContinuationError(
                "cancelled",
                "Provider continuation was stopped or cancelled.",
              ),
            );
        });
        void cancelled.catch(() => {});
        const finished = new Promise<void>((resolve) => {
          finish = resolve;
        });
        const transition = {
          target: provider,
          events: [] as RuntimeEvent[],
          cancelled: false,
          cancel: () => {
            transition.cancelled = true;
            cancel();
          },
          finished,
        };
        transitions.set(session.id, transition);
        signal?.addEventListener("abort", transition.cancel, { once: true });
        let targetBinding: ProviderSessionBinding | undefined;
        const destination = continuationBinding(
          { ...oldBinding, providerInstanceId: target.id },
          target,
          admitted?.target,
        );
        let sourceStopped = false,
          targetAttempted = false,
          overlayChanged = false,
          promoted = false;
        const assertLive = () => {
          if (transition.cancelled)
            throw new ProviderContinuationError(
              "cancelled",
              "Provider continuation was stopped or cancelled.",
            );
          checkAdmission();
        };
        try {
          await source.stopSession(oldBinding);
          sourceStopped = true;
          assertLive();
          overlayChanged = true;
          await prepareContinuation?.(session, target);
          assertLive();
          targetAttempted = true;
          targetBinding = provider.resumeSession({
            session: { ...session, adapterSessionId: nativeId },
            context,
            ...(admitted ? { binding: destination } : {}),
          });
          if (
            targetBinding.status === "failed" ||
            targetBinding.sessionId !== session.id ||
            targetBinding.providerInstanceId !== target.id
          )
            throw new ProviderContinuationError(
              "provider_unavailable",
              "The destination provider could not start the native resume.",
            );
          if (admitted) {
            try {
              const identity = claudeBindingIdentity(targetBinding.runtimePayload?.claudeRuntime);
              if (
                !identity?.runtimeGenerationId ||
                identity.runtimeGenerationId ===
                  oldBinding.runtimePayload?.claudeRuntime?.runtimeGenerationId
              )
                throw new Error("The destination did not create a new runtime generation.");
              assertClaudeRuntimeIdentity(admitted.target, identity);
            } catch (cause) {
              throw new ProviderContinuationError(
                "identity_changed",
                "The destination runtime differs from the admitted Claude profile.",
                cause,
              );
            }
          }
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const receipt = await Promise.race([
              admitted
                ? provider.confirmNativeResume!(targetBinding)
                : provider.discoverCatalog!(targetBinding).then(() => undefined),
              cancelled,
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(
                  () =>
                    reject(
                      new ProviderContinuationError(
                        "provider_unavailable",
                        "Target provider native readiness timed out.",
                      ),
                    ),
                  continuationTimeoutMs,
                );
              }),
            ]);
            if (
              admitted &&
              (!receipt ||
                !("adapterSessionId" in receipt) ||
                receipt.adapterSessionId !== nativeId ||
                receipt.providerInstanceId !== target.id ||
                receipt.runtimeGenerationId !==
                  targetBinding.runtimePayload?.claudeRuntime?.runtimeGenerationId)
            )
              throw new ProviderContinuationError(
                "identity_changed",
                "The destination did not confirm the original native session and runtime generation.",
              );
          } finally {
            if (timer) clearTimeout(timer);
          }
          assertLive();
          if (targetBinding.adapterSessionId !== nativeId)
            throw new ProviderContinuationError(
              "identity_changed",
              "The target provider returned a different native session identity.",
            );
          if (
            transition.events.some(
              (event) =>
                event.type === "approval_request" ||
                event.type === "user_input_request" ||
                (event.type === "error" && event.fatal) ||
                (event.type === "child_work_status" &&
                  !["completed", "failed", "cancelled", "stopped", "finished"].includes(
                    event.status,
                  )) ||
                (event.type === "session_status" && ["stopped", "failed"].includes(event.status)),
            )
          )
            throw new ProviderContinuationError(
              "busy",
              "The destination has pending input or stopped before native readiness.",
            );
          const result = continuationBinding(
            { ...targetBinding, adapterSessionId: nativeId, status: "running" },
            target,
          );
          persistBinding(result);
          promoted = true;
          suppressed.delete(provider);
          transitions.delete(session.id);
          const generation = result.runtimePayload?.claudeRuntime?.runtimeGenerationId;
          if (admitted)
            // Adapter launch events precede its returned binding and can be fenced
            // out while transition ownership still names the source. Admit the
            // persisted, ready generation before projecting any destination events.
            publishEvent({
              sessionId: session.id,
              providerInstanceId: target.id,
              providerKind: target.kind,
              runtimeGenerationId: generation,
              timestamp: now(),
              type: "session_status",
              status: "starting",
            });
          for (const event of transition.events)
            if (!generation || event.runtimeGenerationId === generation) publishEvent(event);
          if (admitted)
            publishEvent({
              sessionId: session.id,
              providerInstanceId: target.id,
              providerKind: target.kind,
              runtimeGenerationId: generation,
              timestamp: now(),
              type: "session_status",
              status: "running",
            });
          await onBindingPromoted?.(result);
          return result;
        } catch (cause) {
          if (promoted)
            throw new ProviderContinuationError(
              "provider_unavailable",
              "The profile continued, but session updates could not be published. Refresh the session.",
              cause,
            );
          suppressed.add(provider);
          let clean = true;
          if (targetAttempted) {
            try {
              await provider.stopSession(targetBinding ?? destination);
            } catch {
              clean = false;
            }
          }
          const current = bindings.get(session.id);
          const ownsSource =
            current?.providerInstanceId === oldBinding.providerInstanceId &&
            current.adapterSessionId === nativeId &&
            current.runtimePayload?.claudeRuntime?.runtimeGenerationId ===
              oldBinding.runtimePayload?.claudeRuntime?.runtimeGenerationId;
          if (clean && overlayChanged && ownsSource) {
            try {
              await prepareContinuation?.(session, sourceInstance);
            } catch {
              clean = false;
            }
          }
          const status = sourceStopped && clean ? "stopped" : "failed";
          if (!ownsSource)
            throw new ProviderContinuationError(
              "identity_changed",
              "Provider continuation was superseded. The current routing identity was preserved.",
              cause,
            );
          persistBinding({ ...oldBinding, status });
          publishEvent({
            sessionId: session.id,
            providerInstanceId: sourceInstance.id,
            providerKind: sourceInstance.kind,
            runtimeGenerationId: oldBinding.runtimePayload?.claudeRuntime?.runtimeGenerationId,
            timestamp: now(),
            type: "session_status",
            status,
          });
          if (!clean)
            throw new ProviderContinuationError(
              "provider_unavailable",
              "Provider continuation failed and cleanup could not be confirmed. The original routing identity is retained in a failed state.",
              cause,
            );
          if (cause instanceof ProviderContinuationError) throw cause;
          throw new ProviderContinuationError(
            "provider_unavailable",
            "Provider continuation failed. The original routing identity is retained; no input was replayed.",
            cause,
          );
        } finally {
          signal?.removeEventListener("abort", transition.cancel);
          transitions.delete(session.id);
          finish();
        }
      });
    }
    pendingHumanRequests.delete(session.id);
    submittedHumanResponses.delete(session.id);
    // First placement/ordinary restart preserves the existing synchronous transport contract.
    if (oldBinding && source.instance.transport !== target.transport)
      throw new Error("Provider transports differ.");
    suppressedSources.get(session.id)?.delete(provider);
    const binding = continuationBinding(provider.resumeSession({ session, context }), target);
    const nativeId =
      binding.adapterSessionId ?? oldBinding?.adapterSessionId ?? session.adapterSessionId;
    const result = {
      ...oldBinding,
      ...binding,
      adapterSessionId: nativeId,
      resumeCursor:
        binding.resumeCursor ??
        (oldBinding?.adapterSessionId === nativeId ? oldBinding?.resumeCursor : undefined) ??
        nativeId,
      runtimePayload: { ...oldBinding?.runtimePayload, ...binding.runtimePayload },
    };
    persistBinding(result);
    const identity = result.runtimePayload?.claudeRuntime;
    if (identity?.transport === "claude-sdk" && identity.runtimeGenerationId)
      // Launch emits synchronously, before this generation has been admitted.
      // Publish its lifecycle after persistence so an empty-input Resume can
      // leave stopped state without fabricating a native readiness receipt.
      publishEvent({
        sessionId: session.id,
        providerInstanceId: target.id,
        providerKind: target.kind,
        runtimeGenerationId: identity.runtimeGenerationId,
        timestamp: now(),
        type: "session_status",
        status: result.status,
      });
    return result;
  };

  const stop = async (session: SessionRecord): Promise<void> => {
    const transition = transitions.get(session.id);
    if (transition) {
      transition.cancel();
      await transition.finished;
      return;
    }
    // The binding survives a stop (deleted only on session delete). Its status
    // is synced separately via `updateBindingStatus` on the real transition, so
    // a recovered binding reflects that the session is no longer live.
    pendingHumanRequests.delete(session.id);
    submittedHumanResponses.delete(session.id);
    await providerFor(session).stopSession(bindingForSession(session));
  };

  const interrupt = (session: SessionRecord): void => {
    providerFor(session).interruptTurn(bindingForSession(session));
  };

  const respondToApproval = async (
    session: SessionRecord,
    requestId: string,
    decision: "allow" | "deny",
    note?: string,
    occurrence?: ApprovalOccurrence,
    choiceId?: string,
  ): Promise<ApprovalAdapterResult> => {
    assertNotTransitioning(session.id);
    beforeInput?.(session);
    const provider = providerFor(session);
    if (
      provider.hasPendingRequest &&
      !listPendingHumanRequests(session).some(
        (request) =>
          request.event.type === "approval_request" && request.event.requestId === requestId,
      )
    )
      return { status: "not_found" };
    const result = await provider.respondToApproval(
      bindingForSession(session),
      requestId,
      decision,
      note,
      occurrence,
      choiceId,
    );
    if (result.status === "accepted") recordHumanResponse(session, requestId, decision);
    return result;
  };

  const respondToUserInput = async (
    session: SessionRecord,
    requestId: string,
    text: string,
  ): Promise<void> => {
    assertNotTransitioning(session.id);
    beforeInput?.(session);
    const provider = providerFor(session);
    if (
      provider.capabilities().structuredApprovals &&
      !listPendingHumanRequests(session).some(
        (request) =>
          request.event.requestId === requestId && request.event.type === "user_input_request",
      )
    ) {
      throw httpError(409, "Provider request is no longer pending. Refresh before answering.");
    }
    const pending = pendingHumanRequests.get(session.id)?.get(requestId);
    await provider.respondToUserInput(bindingForSession(session), requestId, text);
    recordHumanResponse(session, requestId, text, pending);
  };

  const recordHumanResponse = (
    session: SessionRecord,
    requestId: string,
    answer: string,
    pending: PendingHumanRequest | undefined = pendingHumanRequests.get(session.id)?.get(requestId),
  ) => {
    if (!pending) return;
    if (pendingHumanRequests.get(session.id)?.get(requestId) === pending)
      pendingHumanRequests.get(session.id)?.delete(requestId);
    const { event, token } = pending;
    let approval: ProviderResponseReceipt["approval"];
    if (event.type === "approval_request" && (answer === "allow" || answer === "deny"))
      approval = { decision: answer, scope: "request" };
    const timestamp = new Date().toISOString();
    const base = {
      sessionId: session.id,
      providerInstanceId: event.providerInstanceId,
      providerKind: event.providerKind,
      timestamp,
    };
    const response: RuntimeEvent = {
      ...base,
      type: "notice",
      text: `Human response sent for provider request ${requestId}.`,
      providerResponse: {
        target: {
          hostId: session.hostId,
          sessionId: session.id,
          providerInstanceId: event.providerInstanceId,
          token,
        },
        requestId,
        answer,
        ...(approval ? { approval } : {}),
        timestamp,
        delivery: pending.acknowledgedAt ? "acknowledged" : "submitted",
      },
    };
    if (!pending.acknowledgedAt) {
      const submitted = submittedHumanResponses.get(session.id) ?? new Map();
      submitted.set(requestId, { receipt: response.providerResponse!, event });
      submittedHumanResponses.set(session.id, submitted);
    }
    for (const cb of subscribers) cb(response);
    // A status event invalidates inspection in every open view, including views
    // without a subscription to this worker's detailed runtime event stream.
    for (const cb of subscribers)
      cb({
        ...base,
        type: "session_status",
        status: pendingHumanRequests.get(session.id)?.size ? "needs_attention" : "running",
      });
  };

  const renameSession = async (session: SessionRecord, title: string): Promise<void> => {
    const provider = providerFor(session);
    await provider.renameSession?.(bindingForSession(session), title);
  };

  const listPendingHumanRequests = (
    session: ProviderHumanRequestSession,
  ): PendingProviderRequest[] => {
    const provider = providerFor(session);
    if (!provider.capabilities().structuredApprovals) return [];
    const binding = bindings.get(session.id) ?? {
      sessionId: session.id,
      providerInstanceId: provider.instance.id,
      adapterSessionId: session.adapterSessionId,
      status: session.status,
    };
    return [...(pendingHumanRequests.get(session.id)?.values() ?? [])]
      .filter(({ event }) => event.providerInstanceId === provider.instance.id)
      .filter(({ event }) => provider.hasPendingRequest?.(binding, event.requestId) !== false)
      .map(({ token, event }) => ({
        transport: provider.instance.transport,
        target: {
          hostId: session.hostId,
          sessionId: session.id,
          providerInstanceId: event.providerInstanceId,
          token,
        },
        event,
      }));
  };

  const synthesizeSessionIdentity = async (
    request: StartSessionRequest,
    context: FilesystemContextRecord,
    signal?: AbortSignal,
  ): Promise<SessionIdentity | undefined> =>
    providerForRequest(request).synthesizeSessionIdentity?.({
      prompt: request.prompt,
      context,
      runtimeAdapter: request.runtimeAdapter,
      signal,
    });

  const fork = (
    parentSession: SessionRecord,
    childSession: SessionRecord,
    context: FilesystemContextRecord,
    request: ForkSessionRequest,
  ): ProviderSessionBinding | undefined => {
    beforeInput?.(childSession, context);
    const provider = providerFor(parentSession);
    if (!provider.fork) return undefined;
    const childInput: StartSessionInput = {
      session: childSession,
      context,
      request: {
        runtimeAdapter: childSession.runtimeAdapter,
        prompt: request.prompt ?? childSession.prompt,
        title: request.title,
        worktree: request.worktree,
      },
    };
    const binding = provider.fork(bindingForSession(parentSession), childInput);
    persistBinding(binding);
    return binding;
  };

  const getBinding = (sessionId: string): ProviderSessionBinding | undefined =>
    bindings.get(sessionId);

  const onEvent = (cb: (event: RuntimeEvent) => void): (() => void) => {
    subscribers.add(cb);
    return () => {
      subscribers.delete(cb);
    };
  };

  return {
    continuationReason,
    continueProfile: (session, context, request, signal) =>
      resume(session, context, request.providerInstanceId, undefined, request, signal),
    start,
    resume,
    followUp,
    stop,
    fork,
    interrupt,
    respondToApproval,
    respondToUserInput,
    listPendingHumanRequests,
    renameSession,
    synthesizeSessionIdentity,
    persistRuntimeBinding: (binding, expected) => {
      assertNotTransitioning(binding.sessionId);
      const current = bindings.get(binding.sessionId);
      const generation = current?.runtimePayload?.claudeRuntime?.runtimeGenerationId;
      if (
        current &&
        (current.providerInstanceId !== binding.providerInstanceId ||
          (generation &&
            generation !== binding.runtimePayload?.claudeRuntime?.runtimeGenerationId &&
            (!expected || expected.runtimeGenerationId !== generation)))
      )
        throw new ProviderContinuationError(
          "identity_changed",
          "A superseded runtime cannot replace the current provider binding.",
        );
      const identity = binding.runtimePayload?.claudeRuntime;
      if (
        identity?.transport === "claude-sdk" &&
        identity.runtimeGenerationId &&
        identity.runtimeGenerationId !== generation
      ) {
        // Lazy reconnects also emit launch synchronously, before their binding
        // write. Admit the generation to canonical lifecycle projection before
        // the adapter can dispatch the explicitly accepted user input.
        persistBinding({ ...binding, status: "starting" });
        publishEvent({
          sessionId: binding.sessionId,
          providerInstanceId: binding.providerInstanceId,
          providerKind: "claude-code",
          runtimeGenerationId: identity.runtimeGenerationId,
          timestamp: now(),
          type: "session_status",
          status: "starting",
        });
      } else persistBinding(binding);
    },
    getBinding,
    updateBindingStatus,
    forgetBinding,
    onEvent,
    providerFor,
    forgetProviderInstance,
  };
}
