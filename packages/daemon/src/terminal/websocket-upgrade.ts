import type { Server } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import type { HostRecord, SessionRecord } from "@agent-canvas/shared";
import { verifySignedRequestIfRequired } from "../auth/signed-mutations";
import { browserPrincipal } from "../deployment/browser-principal";
import type { LiveTerminalBackend } from "./backends";
import { addTerminalClient, onTerminalBackendAttached } from "./client-connections";
import { TerminalClientChannel } from "./client-flow-control";
import { handleTerminalClientMessage } from "./client-message-handler";
import { keepSocketAlive, TERMINAL_PING_INTERVAL_MS } from "./socket-keepalive";

/** Zero-length binary frame; see the keepalive comment at the call site. */
const TERMINAL_KEEPALIVE_FRAME = new Uint8Array(0);
import { bridgeRemoteTerminal as bridgeRemoteHostTerminal } from "./remote-terminal-bridge";

const RESIZE_SNAPSHOT_SETTLE_MS = 75;
const BACKEND_WAIT_MS = 5_000;

export function configureTerminalWebSocketUpgrade({
  server,
  bindHost,
  port,
  localHostId,
  liveTerminalSessions,
  getSession,
  listHosts,
  upsertHost,
  assertLocalWritable,
  assertHostWritable,
  assertTerminalAllowed,
  readLocalTerminalLog,
  getTrustRecord,
  signedRequestHeaders,
  requestTerminalRecovery,
  backendWaitMs = BACKEND_WAIT_MS,
  pingIntervalMs = TERMINAL_PING_INTERVAL_MS,
  deployment,
}: {
  server: Server;
  bindHost: string;
  port: number;
  localHostId: string;
  liveTerminalSessions: ReadonlyMap<string, LiveTerminalBackend>;
  getSession: (sessionId: string) => SessionRecord | undefined;
  listHosts: () => HostRecord[];
  upsertHost: () => HostRecord;
  assertLocalWritable: (action: string) => void;
  assertHostWritable: (host: HostRecord, action: string) => void;
  assertTerminalAllowed: (host: HostRecord, action: string) => void;
  readLocalTerminalLog: (sessionId: string) => string;
  getTrustRecord: (hostId: string) => { publicKey: string } | undefined;
  signedRequestHeaders: (targetUrl: string, init?: RequestInit) => Headers;
  requestTerminalRecovery?: (sessionId: string) => void;
  /** Test seam; production bounds an unattached viewer to five seconds. */
  backendWaitMs?: number;
  /** Test seam; production uses TERMINAL_PING_INTERVAL_MS. */
  pingIntervalMs?: number;
  deployment?: import("../deployment/service").DeploymentService;
}) {
  const terminalWss = new WebSocketServer({ noServer: true });
  const observeClient = (client: WebSocket) => {
    const unwatch = deployment?.watchAccess(() => client.close(1008, "Session access changed"));
    client.once("close", () => unwatch?.());
  };

  // Geometry-aware viewers parse output at the shared grid even when their
  // own viewport is smaller. Let the focused viewer use its available space;
  // cached panes and background windows must not pin it to an old small grid.
  // Raw-output clients still constrain the grid to prevent wrapped corruption.
  type ViewerSize = {
    cols: number;
    rows: number;
    outputGeometry: boolean;
    visible: boolean;
    focused: boolean;
    activated: number;
  };
  const clientSizes = new Map<string, Map<WebSocket, ViewerSize>>();
  const appliedSizes = new Map<string, { cols: number; rows: number }>();
  const appliedBackends = new Map<string, LiveTerminalBackend>();
  const resizeListeners = new Map<WebSocket, () => void>();
  let activation = 0;

  const selectedClientSize = (sessionId: string) => {
    const sizes = clientSizes.get(sessionId);
    if (!sizes?.size) return undefined;
    const viewers = [...sizes.values()];
    const owner = viewers
      .filter((viewer) => viewer.visible)
      .sort((a, b) => Number(b.focused) - Number(a.focused) || b.activated - a.activated)[0];
    const size = owner ?? appliedSizes.get(sessionId) ?? viewers[0]!;
    let { cols, rows } = size;
    for (const viewer of viewers) {
      if (viewer.outputGeometry) continue;
      cols = Math.min(cols, viewer.cols);
      rows = Math.min(rows, viewer.rows);
    }
    return { cols, rows };
  };

  const applyClientSize = (sessionId: string) => {
    const size = selectedClientSize(sessionId);
    const liveTerminal = liveTerminalSessions.get(sessionId);
    if (!size || !liveTerminal) return undefined;
    const previous = appliedSizes.get(sessionId);
    if (
      appliedBackends.get(sessionId) !== liveTerminal ||
      previous?.cols !== size.cols ||
      previous.rows !== size.rows
    ) {
      liveTerminal.resize(size.cols, size.rows);
      appliedSizes.set(sessionId, size);
      appliedBackends.set(sessionId, liveTerminal);
      // Every viewer shares this PTY, including viewers that did not resize.
      for (const viewer of clientSizes.get(sessionId)!.keys()) resizeListeners.get(viewer)?.();
    }
    return size;
  };

  const bridgeRemoteTerminal = (client: WebSocket, targetHostId: string, sessionId: string) => {
    bridgeRemoteHostTerminal({
      client,
      targetHostId,
      sessionId,
      findHost: (hostToFind) => listHosts().find((candidate) => candidate.id === hostToFind),
      assertWritable: assertHostWritable,
      assertTerminal: assertTerminalAllowed,
      signedRequestHeaders,
    });
  };

  terminalWss.on("connection", (client, request) => {
    const url = new URL(
      request.url ?? "/",
      `http://${request.headers.host ?? `${bindHost}:${port}`}`,
    );
    const match =
      url.pathname.match(/^\/ws\/sessions\/([^/]+)\/terminal$/) ??
      url.pathname.match(new RegExp(`^/ws/hosts/${localHostId}/sessions/([^/]+)/terminal$`));
    const sessionId = match?.[1];
    const session = sessionId ? getSession(sessionId) : undefined;
    if (!sessionId || !session) {
      client.close(1008, "Unknown session");
      return;
    }
    // Native clients render through rmux, but their grid must still participate
    // in the same ownership and output metadata as browser viewers. This socket
    // carries geometry only: no second copy of terminal output or PTY input.
    const nativeViewer = url.searchParams.get("viewer") === "native";
    try {
      assertLocalWritable("Terminal WebSocket");
      assertTerminalAllowed(upsertHost(), "Terminal WebSocket");
    } catch (error) {
      client.close(1008, error instanceof Error ? error.message : "Terminal WebSocket blocked");
      return;
    }

    // A viewer that vanishes without a FIN would otherwise stay in
    // `clientSizes` forever, pinning the shared rmux window to its grid.
    const stopKeepalive = keepSocketAlive(client, pingIntervalMs, undefined, () => {
      // An empty BINARY frame. Output envelopes are always nonempty, so
      // the client can recognise a keepalive without parsing the output stream,
      // and it deliberately bypasses the flow-control queue: a viewer that is
      // backlogged still has to hear that the link is alive.
      if (client.readyState === client.OPEN)
        client.send(TERMINAL_KEEPALIVE_FRAME, { binary: true });
    });

    const liveTerminalAtConnect = liveTerminalSessions.get(sessionId);
    let outputGeometry = nativeViewer;
    const readyNativeViewer = () => {
      if (!nativeViewer) return;
      if (liveTerminalSessions.get(sessionId)?.source !== "rmux-control") {
        client.close(1008, "Native terminal requires an attached rmux backend");
        return;
      }
      client.send(JSON.stringify({ type: "native-ready" }));
    };
    // Every byte this client is sent goes through its own queue, so a viewer
    // that stops draining is resynced rather than allowed to stall the session.
    const channel = new TerminalClientChannel({
      socket: client,
      encodeOutput: (data) => {
        const size = appliedSizes.get(sessionId);
        // Negotiate binary envelopes so older clients still receive raw text.
        // Each frame keeps its grid while waiting in the flow-control queue.
        return outputGeometry && size
          ? Buffer.from(JSON.stringify({ type: "output", ...size, data }))
          : data;
      },
      getResyncSnapshot: () => {
        const liveTerminal = liveTerminalSessions.get(sessionId);
        const size = selectedClientSize(sessionId);
        if (!liveTerminal?.snapshot || !size) return undefined;
        return liveTerminal.snapshot(size.cols, size.rows) || undefined;
      },
    });
    let snapshotPrimed =
      nativeViewer || Boolean(liveTerminalAtConnect && !liveTerminalAtConnect.snapshot);
    let removeClient: (() => void) | undefined;
    let removeBackendListener: (() => void) | undefined;
    let snapshotFallbackTimer: ReturnType<typeof setTimeout> | undefined;
    let resizeSnapshotTimer: ReturnType<typeof setTimeout> | undefined;
    let backendWaitTimer: ReturnType<typeof setTimeout> | undefined;

    const primeClient = (cols: number, rows: number) => {
      const liveTerminal = liveTerminalSessions.get(sessionId);
      if (snapshotPrimed || !liveTerminal?.snapshot) return;
      snapshotPrimed = true;
      if (snapshotFallbackTimer) {
        clearTimeout(snapshotFallbackTimer);
        snapshotFallbackTimer = undefined;
      }
      removeClient ??= addTerminalClient(sessionId, client, channel);
      void channel
        .resync(() => liveTerminal.snapshot!(cols, rows))
        .then((captured) => {
          if (!captured && client.readyState === client.OPEN) scheduleResizeSnapshot();
        });
    };

    const scheduleResizeSnapshot = () => {
      if (nativeViewer) return;
      if (!liveTerminalSessions.get(sessionId)?.snapshot || !snapshotPrimed) return;
      // Claude Code can redraw its prompt at the new bottom row without
      // clearing old prompt rows. Resync after SIGWINCH, only when the shared
      // grid changes; focus/visibility alone must not reset viewer scrollback.
      if (resizeSnapshotTimer) clearTimeout(resizeSnapshotTimer);
      resizeSnapshotTimer = setTimeout(() => {
        resizeSnapshotTimer = undefined;
        // Another viewer may have resized or disconnected while this timer
        // waited. Never replay a size captured by the earlier resize callback.
        const size = selectedClientSize(sessionId);
        const liveTerminal = liveTerminalSessions.get(sessionId);
        if (!size || !liveTerminal?.snapshot || client.readyState !== client.OPEN) return;
        void channel
          .resync(() => liveTerminal.snapshot!(size.cols, size.rows))
          .then((captured) => {
            if (!captured && client.readyState === client.OPEN) scheduleResizeSnapshot();
          });
      }, RESIZE_SNAPSHOT_SETTLE_MS);
      resizeSnapshotTimer.unref?.();
    };
    resizeListeners.set(client, scheduleResizeSnapshot);

    const scheduleSnapshotFallback = () => {
      // The browser reports its fitted grid as its first message. Snapshot at that
      // exact size so a 120x36 frame is never painted into (for example) a
      // 103x14 drawer and clipped before the subsequent resize. Non-browser
      // clients that never send a resize still attach at the daemon default.
      snapshotFallbackTimer = setTimeout(() => {
        const sizes = clientSizes.get(sessionId) ?? new Map();
        clientSizes.set(sessionId, sizes);
        sizes.set(client, {
          cols: 120,
          rows: 36,
          outputGeometry: false,
          visible: true,
          focused: false,
          activated: 0,
        });
        const size = applyClientSize(sessionId);
        if (size) primeClient(size.cols, size.rows);
      }, 250);
      snapshotFallbackTimer.unref?.();
    };

    if (nativeViewer) {
      if (liveTerminalAtConnect) readyNativeViewer();
    } else if (liveTerminalAtConnect?.snapshot) {
      scheduleSnapshotFallback();
    } else {
      removeClient = addTerminalClient(sessionId, client, channel);
    }
    if (!liveTerminalAtConnect) {
      removeBackendListener = onTerminalBackendAttached(sessionId, () => {
        if (client.readyState !== client.OPEN) return;
        const liveTerminal = liveTerminalSessions.get(sessionId);
        if (!liveTerminal) return;
        if (backendWaitTimer) clearTimeout(backendWaitTimer);
        backendWaitTimer = undefined;
        removeBackendListener?.();
        removeBackendListener = undefined;
        // A resize received during startup is already saved in clientSizes.
        // Apply it before capturing the newly attached backend's current screen.
        const size = applyClientSize(sessionId);
        if (nativeViewer) readyNativeViewer();
        else if (liveTerminal.snapshot) {
          if (size) primeClient(size.cols, size.rows);
          else scheduleSnapshotFallback();
        } else snapshotPrimed = true;
      });
    }
    const waitingForBackend =
      session.status === "starting" ||
      session.status === "running" ||
      session.status === "needs_attention";
    if (!liveTerminalAtConnect && waitingForBackend) {
      requestTerminalRecovery?.(sessionId);
      // Transport keepalives do not prove a live terminal. Bound this wait so
      // existing clients enter their visible reconnect path instead of hanging
      // forever on a healthy WebSocket carrying no screen.
      backendWaitTimer = setTimeout(() => {
        backendWaitTimer = undefined;
        if (!liveTerminalSessions.has(sessionId) && client.readyState === client.OPEN)
          client.close(1013, "Terminal attachment unavailable; reconnecting");
      }, backendWaitMs);
      backendWaitTimer.unref?.();
    }
    if (!nativeViewer && !liveTerminalAtConnect && !waitingForBackend) {
      // A resumed session can advertise its active state before its PTY is
      // attached. Keep this viewer subscribed to the upcoming live output;
      // replaying the full archive here paints every historical TUI redraw.
      // Inactive sessions retain the legacy socket replay fallback.
      const replay = readLocalTerminalLog(sessionId);
      if (replay) channel.send(replay);
    }

    client.on("message", (data, isBinary) => {
      if (nativeViewer && isBinary) return;
      // Not gated on a live terminal: an ack must still be credited after the
      // PTY has gone, or a client that was mid-backlog never drains its queue.
      const liveTerminal = liveTerminalSessions.get(sessionId);
      const action = handleTerminalClientMessage({
        sessionId,
        data,
        isBinary,
        liveTerminal,
      });
      if (action?.type === "ack") {
        channel.ack(action.units);
        return;
      }
      if (action?.type === "resize") {
        outputGeometry ||= action.outputGeometry === true;
        const sizes = clientSizes.get(sessionId) ?? new Map<WebSocket, ViewerSize>();
        clientSizes.set(sessionId, sizes);
        const previous = sizes.get(client);
        // Visibility/focus only release constraints once the client can parse
        // geometry envelopes. Older clients always retain their safe bounds.
        const visible = !outputGeometry || action.visible !== false;
        const focused = outputGeometry && visible && action.focused === true;
        const activated = focused && !previous?.focused ? ++activation : (previous?.activated ?? 0);
        sizes.set(client, {
          cols: action.cols,
          rows: action.rows,
          outputGeometry,
          visible,
          focused,
          activated,
        });
        const effective = applyClientSize(sessionId) ?? action;
        if (!snapshotPrimed) {
          primeClient(effective.cols, effective.rows);
        }
      }
    });
    const removeClientIfNeeded = () => {
      stopKeepalive();
      if (snapshotFallbackTimer) {
        clearTimeout(snapshotFallbackTimer);
        snapshotFallbackTimer = undefined;
      }
      if (resizeSnapshotTimer) {
        clearTimeout(resizeSnapshotTimer);
        resizeSnapshotTimer = undefined;
      }
      channel.dispose();
      if (backendWaitTimer) clearTimeout(backendWaitTimer);
      backendWaitTimer = undefined;
      removeBackendListener?.();
      removeBackendListener = undefined;
      resizeListeners.delete(client);
      removeClient?.();
      const sizes = clientSizes.get(sessionId);
      if (sizes?.delete(client)) {
        if (sizes.size) applyClientSize(sessionId);
        else {
          clientSizes.delete(sessionId);
          appliedSizes.delete(sessionId);
          appliedBackends.delete(sessionId);
        }
      }
    };
    client.on("close", removeClientIfNeeded);
    client.on("error", removeClientIfNeeded);
  });

  server.on("upgrade", (request, socket, head) => {
    void (async () => {
      const url = new URL(
        request.url ?? "/",
        `http://${request.headers.host ?? `${bindHost}:${port}`}`,
      );
      try {
        if (!browserPrincipal(request))
          await verifySignedRequestIfRequired(request, url, getTrustRecord);
        const dispatch = () => {
          const remoteMatch = url.pathname.match(
            /^\/ws\/hosts\/([^/]+)\/sessions\/([^/]+)\/terminal$/,
          );
          if (remoteMatch && remoteMatch[1] !== localHostId) {
            terminalWss.handleUpgrade(request, socket, head, (client) => {
              observeClient(client);
              bridgeRemoteTerminal(
                client,
                decodeURIComponent(remoteMatch[1]),
                decodeURIComponent(remoteMatch[2]),
              );
            });
            return;
          }
          if (
            url.pathname.match(/^\/ws\/sessions\/[^/]+\/terminal$/) ||
            url.pathname.match(new RegExp(`^/ws/hosts/${localHostId}/sessions/[^/]+/terminal$`))
          ) {
            terminalWss.handleUpgrade(request, socket, head, (client) => {
              observeClient(client);
              terminalWss.emit("connection", client, request);
            });
            return;
          }
          socket.destroy();
        };
        if (deployment) await deployment.terminalUpgrade(request, socket, head, url, dispatch);
        else dispatch();
      } catch {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
      }
    })();
  });
}
