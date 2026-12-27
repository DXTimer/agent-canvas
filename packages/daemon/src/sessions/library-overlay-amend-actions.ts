import type {
  FilesystemContextRecord,
  HostRecord,
  LibraryAssetRef,
  SessionLibraryOverlay,
  SessionRecord,
  UpdateSessionLibraryOverlayRequest,
  UpdateSessionLibraryOverlayResponse,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import type { FetchSignedJson } from "../hosts/fleet-fan-out";

type AmendDeps = {
  getSession: (sessionId: string) => SessionRecord | undefined;
  remoteHostForSession: (sessionId: string) => Promise<HostRecord | null>;
  fetchSignedJson: FetchSignedJson;
  assertHostWritable: (host: HostRecord, action: string) => void;
  assertLocalWritable: (action: string) => void;
  assertSessionInputAllowed: (sessionId: string) => void;
  prepareLibraryAssets: (items: LibraryAssetRef[], hostId: string) => Promise<void>;
  listContexts: () => FilesystemContextRecord[];
  /** Normalizes a requested overlay (expands a preset, dedupes, validates ids). */
  resolveLibraryOverlay: (
    overlay: SessionLibraryOverlay | undefined,
  ) => SessionLibraryOverlay | undefined;
  /** Writes the overlay tree for `session` from its current `launchOptions`. */
  materializeLibraryOverlay: (session: SessionRecord) => void | Promise<void>;
  persistLaunchOptions: (session: SessionRecord) => void;
  recordEvent: (
    sessionId: string,
    kind: string,
    summary: string,
    options?: { level?: string; body?: string },
  ) => Promise<unknown>;
  /**
   * Relaunches the agent against the SAME conversation, or returns false when
   * this session's transport cannot do that. Implemented for the Claude PTY
   * (kill + `--resume`); every other transport reports "next-start".
   */
  restartInPlace: (session: SessionRecord, context: FilesystemContextRecord) => Promise<boolean>;
  now: () => string;
};

/** Statuses where a relaunch is meaningful — anything else has no live process. */
const LIVE_STATUSES = new Set(["starting", "running", "needs_attention"]);

export function createSessionLibraryOverlayAmendActions(deps: AmendDeps) {
  return async function updateSessionLibraryOverlay(
    sessionId: string,
    request: UpdateSessionLibraryOverlayRequest,
  ): Promise<UpdateSessionLibraryOverlayResponse> {
    if (!Array.isArray(request.items)) {
      throw httpError(400, "A Library overlay amendment must send the full item list.");
    }
    const session = deps.getSession(sessionId);
    if (!session) {
      const remote = await deps.remoteHostForSession(sessionId);
      if (!remote) throw httpError(404, `Unknown session: ${sessionId}`);
      deps.assertHostWritable(remote, "Session Library amendment");
      await deps.prepareLibraryAssets(request.items, remote.id);
      return deps.fetchSignedJson<UpdateSessionLibraryOverlayResponse>(
        remote,
        `${remote.address}/api/sessions/${encodeURIComponent(sessionId)}/library-overlay`,
        60_000,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request),
        },
      );
    }
    deps.assertLocalWritable("Session Library amendment");
    deps.assertSessionInputAllowed(sessionId);
    await deps.prepareLibraryAssets(request.items, session.hostId);

    // `items` is the complete desired set. An empty list is a legitimate
    // request — "carry nothing" — but `resolveSessionLibraryOverlay` rejects an
    // empty overlay, so an empty amendment clears the field instead of
    // resolving to one. Both paths still re-materialize below, which is what
    // makes a removal actually reach the disk the next launch reads.
    const overlay = request.items.length
      ? deps.resolveLibraryOverlay({ items: request.items })
      : undefined;

    const amended = {
      ...session,
      launchOptions: { ...session.launchOptions, libraryOverlay: overlay },
    };
    if (!overlay) delete amended.launchOptions.libraryOverlay;
    // An explicitly validated replacement repairs a corrupted persisted overlay.
    delete amended.launchOptions.libraryOverlayError;

    // Materialize eagerly rather than at the next start. The overlay tree is
    // what `--plugin-dir` points at, so writing it now means a resume, a
    // recovery, or a daemon restart all pick the amendment up without any of
    // them having to know this route exists.
    await deps.materializeLibraryOverlay(amended);
    deps.persistLaunchOptions(amended);
    session.launchOptions = amended.launchOptions;

    const names = request.items.length ? `${request.items.length} asset(s)` : "no assets";
    const wantsRestart = (request.apply ?? "next-start") === "restart";
    const live = LIVE_STATUSES.has(session.status);
    const context = deps.listContexts().find((candidate) => candidate.id === session.contextId);

    if (!wantsRestart || !live || !context) {
      await deps.recordEvent(
        sessionId,
        "progress",
        `Session Library overlay updated to ${names}.`,
        {
          body: live
            ? "The agent process keeps its current MCP servers until it is next started or resumed."
            : "It will be applied the next time this session starts.",
        },
      );
      return { session, restarted: false };
    }

    const restarted = await deps.restartInPlace(session, context);
    await deps.recordEvent(
      sessionId,
      "progress",
      `Session Library overlay updated to ${names}.`,
      restarted
        ? { body: "The agent was relaunched against the same conversation to load it." }
        : {
            level: "warning",
            body: "This transport cannot reload MCP servers in place; the change applies on the next start.",
          },
    );
    return { session, restarted };
  };
}
