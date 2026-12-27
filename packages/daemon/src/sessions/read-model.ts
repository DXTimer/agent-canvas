import type {
  HostRecord,
  NormalizedEventRecord,
  ProviderInstanceRecord,
  ProviderSessionBinding,
  SessionPage,
  SessionPageQuery,
  SessionUsageQuery,
  SessionRecord,
  SessionUsageRecord,
} from "@agent-canvas/shared";
import {
  defaultInstanceIdForDriver,
  sessionHasAuthoritativePlacement,
  sessionPlacement,
} from "@agent-canvas/shared";
import { fleetEventRecords, fleetSessionRecords, fleetUsageRecords } from "./fleet-records";
import type { FetchSignedJson } from "../hosts/fleet-fan-out";
import { runtimeAttachmentForSession } from "./runtime-attachment";
import { filterUsageRecords } from "../usage/filters";
import {
  listEvents as listEventsFromStore,
  listBootstrapSessions as listBootstrapSessionsFromStore,
  getSession as getSessionFromStore,
  listProviderInstances as listProviderInstancesFromStore,
  listSessions as listSessionsFromStore,
  listSessionPage as listSessionPageFromStore,
  listUsage as listUsageFromStore,
  type SessionStoreDatabase,
} from "./store";
import type { LiveTerminalBackend } from "../terminal/backends";

export function createSessionReadModel({
  db,
  localHostId,
  liveTerminalSessions,
  terminalBackendKind,
  findClaudeHookSessionId,
  findClaudeResumeId,
  findCodexSessionId,
  pairedRemoteHosts,
  fetchSignedJson,
  markHostFetchFailed,
  getProviderBinding,
  unrecoverableTerminalSessions,
}: {
  db: SessionStoreDatabase;
  localHostId: string;
  liveTerminalSessions: ReadonlyMap<string, LiveTerminalBackend>;
  terminalBackendKind: string;
  findClaudeHookSessionId: (sessionId: string) => string;
  findClaudeResumeId: (sessionId: string) => string;
  findCodexSessionId: (session: SessionRecord) => string;
  pairedRemoteHosts: () => HostRecord[];
  fetchSignedJson: FetchSignedJson;
  markHostFetchFailed: (host: HostRecord) => void;
  /**
   * Late-bound resolver for a session's persisted provider binding. Injected as
   * a closure (not the value) because the ProviderService is constructed AFTER
   * this read-model at module init; it is only ever invoked at request time, so
   * the reference is live by then. Used to stamp `transport` on each serialized
   * session.
   */
  getProviderBinding: (sessionId: string) => ProviderSessionBinding | undefined;
  unrecoverableTerminalSessions?: ReadonlySet<string>;
}) {
  const isLocallyOwned = (session: SessionRecord) =>
    sessionHasAuthoritativePlacement(session) &&
    sessionPlacement(session).ownerHostId === localHostId;
  // Resolve a session's bound transport: its binding's provider-instance
  // transport, falling back to the adapter's default instance (covers unbound /
  // pre-existing rows). `instances` is queried once per listSessions call and
  // threaded in so decorating N sessions is one instance read, not N.
  const profileForSession = (
    session: SessionRecord,
    instances: ProviderInstanceRecord[],
  ): ProviderInstanceRecord | undefined => {
    const instanceId =
      getProviderBinding(session.id)?.providerInstanceId ??
      defaultInstanceIdForDriver(session.runtimeAdapter);
    return instances.find(
      (instance) => instance.id === instanceId && instance.hostId === session.hostId,
    );
  };

  const decorateSessionAttachment = (
    session: SessionRecord,
    instances: ProviderInstanceRecord[] = listProviderInstancesFromStore(db),
  ): SessionRecord => {
    const profile = profileForSession(session, instances);
    const decorated: SessionRecord = {
      ...session,
      transport: profile?.transport,
      providerProfile: profile
        ? { id: profile.id, label: profile.label, enabled: profile.enabled }
        : undefined,
    };
    return {
      ...decorated,
      runtimeAttachment: runtimeAttachmentForSession(decorated, {
        liveTerminalSessions,
        terminalBackendKind,
        findClaudeHookSessionId,
        findClaudeResumeId,
        findCodexSessionId,
        unrecoverableTerminalSessions,
      }),
    };
  };

  const listSessions = (): SessionRecord[] => {
    const instances = listProviderInstancesFromStore(db);
    return listSessionsFromStore(db, localHostId)
      .filter(isLocallyOwned)
      .map((session) => decorateSessionAttachment(session, instances));
  };

  const listBootstrapSessions = () => {
    const instances = listProviderInstancesFromStore(db);
    const result = listBootstrapSessionsFromStore(db, 200, 25, localHostId);
    return {
      ...result,
      sessions: result.sessions
        .filter(isLocallyOwned)
        .map((session) => decorateSessionAttachment(session, instances)),
    };
  };

  const listSessionPage = (query: SessionPageQuery = {}): SessionPage => {
    const instances = listProviderInstancesFromStore(db);
    const page = listSessionPageFromStore(db, query, localHostId);
    return {
      ...page,
      sessions: page.sessions
        .filter(isLocallyOwned)
        .map((session) => decorateSessionAttachment(session, instances)),
    };
  };

  const getSession = (sessionId: string): SessionRecord | undefined => {
    const session = getSessionFromStore(db, sessionId, localHostId);
    return session && isLocallyOwned(session) ? decorateSession(session) : undefined;
  };

  /**
   * Decorate a session record the caller already holds.
   *
   * `transport` and `runtimeAttachment` are DERIVED, not stored: every session
   * that leaves this daemon over the REST read model gets them stamped here. A
   * `session_status` delta carrying a raw store row therefore describes the same
   * session with two fields missing, and the control client — which replaces its
   * copy wholesale on a delta — loses them until the next refetch. That is what
   * made the terminal go read-only (`live` is gated on
   * `runtimeAttachment.state === "attached"`) the moment an agent asked a
   * question, and stay that way until the tab was reloaded.
   *
   * Exposed so an emit site that must broadcast the record its own write
   * produced — not a fresh read that a later interleaving may have moved — can
   * still ship a complete one. The decoration is a pure derivation from the
   * record plus live runtime state, so it does not re-read the session row.
   */
  const decorateSession = (session: SessionRecord): SessionRecord =>
    decorateSessionAttachment(session, listProviderInstancesFromStore(db));

  const listEvents = (sessionId?: string): NormalizedEventRecord[] =>
    listEventsFromStore(db, sessionId);

  const listUsage = (query: SessionUsageQuery = {}): SessionUsageRecord[] =>
    filterUsageRecords({
      usage: listUsageFromStore(db, query.sessionId),
      sessions: listSessions(),
      query,
    });

  /**
   * `fleetSessions`/`fleetEvents`/`fleetUsage` project the fan-out envelope down
   * to its `records`. `GET /api/sessions`, `/api/events` and `/api/usage` answer
   * a bare array today and must keep doing so: `?scope=local` is what paired
   * daemons of possibly different versions read, and the fleet-scope array is
   * asserted by `scripts/verify-session-relocation-two-daemon.mjs`. The
   * `partial`/`failures` the fan-out now computes reach the control UI through
   * the enveloped `/api/snapshot` and `/api/bootstrap` reads instead.
   */
  const fleetSessions = async (): Promise<SessionRecord[]> =>
    (
      await fleetSessionRecords({
        localSessions: listSessions(),
        remoteHosts: pairedRemoteHosts(),
        fetchSignedJson,
        markHostFetchFailed,
      })
    ).records;

  const fleetEvents = async (sessionId?: string): Promise<NormalizedEventRecord[]> =>
    (
      await fleetEventRecords({
        localEvents: listEvents(sessionId),
        sessionId,
        remoteHosts: pairedRemoteHosts(),
        fetchSignedJson,
        markHostFetchFailed,
      })
    ).records;

  const fleetUsage = async (query: SessionUsageQuery = {}): Promise<SessionUsageRecord[]> =>
    (
      await fleetUsageRecords({
        localUsage: listUsage(query),
        query,
        remoteHosts: pairedRemoteHosts(),
        fetchSignedJson,
        markHostFetchFailed,
      })
    ).records;

  return {
    listSessions,
    listBootstrapSessions,
    listSessionPage,
    getSession,
    decorateSession,
    listEvents,
    listUsage,
    fleetSessions,
    fleetEvents,
    fleetUsage,
  };
}
