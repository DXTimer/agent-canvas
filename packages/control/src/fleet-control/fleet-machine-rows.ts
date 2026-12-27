import type { HostRecord } from "@agent-canvas/shared";
import type { Machine } from "./types";

type ColorMap = Record<string, string>;

type FleetMachineRowsOptions = {
  machines: Machine[];
  hosts: HostRecord[];
  colors: ColorMap;
  toolColor: ColorMap;
  fleetActionErrors: Record<string, string>;
  openSessionsForHost: (hostId: string) => void;
  retryMachine: (machineId: string) => void;
  restartMachineDaemon: (machineId: string) => void;
  runSetup: (machineId: string) => void;
  runUpdate: (machineId: string) => void;
  openEditMachine: (machineId: string) => void;
  openManualPairMachine: (machineId: string) => void;
};

export function buildFleetMachineRows({
  machines,
  hosts,
  colors: C,
  toolColor,
  fleetActionErrors,
  openSessionsForHost,
  retryMachine,
  restartMachineDaemon,
  runSetup,
  runUpdate,
  openEditMachine,
  openManualPairMachine,
}: FleetMachineRowsOptions) {
  const controllerReleaseId = hosts.find((host) => host.reachableVia === "local")?.release?.id;
  const machineRows = machines.map((m) => {
    const actionError = fleetActionErrors[m.id] || "";
    const updateAvailable =
      !!controllerReleaseId && !!m.release?.id && m.release.id !== controllerReleaseId;
    const map = {
      live: {
        dot: C.green,
        label: "LIVE",
        fg: "#7ee29a",
        bg: "rgba(63,185,80,.13)",
        border: "#1f2a22",
      },
      flaky: {
        dot: C.amber,
        label: "FLAKY",
        fg: "#e8c06a",
        bg: "rgba(227,160,8,.13)",
        border: "#2a2418",
      },
      offline: {
        dot: C.red,
        label: "OFFLINE",
        fg: "#e88a85",
        bg: "rgba(248,81,73,.13)",
        border: "#2a1c1b",
      },
      new: {
        dot: C.gray,
        label: "NEW",
        fg: "#b6b6bf",
        bg: "rgba(139,139,149,.13)",
        border: "#26262d",
      },
    }[m.status];
    const allTools = ["codex", "claude", "gemini", "cursor"];
    const tools = allTools.map((t) => {
      const on = m.tools.includes(t);
      const allowed = m.allowedTools.includes(t);
      return {
        name: t,
        on,
        allowed,
        enabled: on && allowed,
        fg: on && allowed ? toolColor[t] || "#cfcfd6" : "#46464e",
        bd: on && allowed ? "#2a2a31" : "#1c1c20",
        bg: on && allowed ? "#15151a" : "transparent",
      };
    });
    const trustBadges = [
      m.readOnly
        ? { label: "read-only", fg: "#e8c06a", bd: "#3b301b", bg: "rgba(227,160,8,.1)" }
        : null,
      m.terminalPermission
        ? null
        : { label: "terminal off", fg: "#cf6f6a", bd: "#3a2422", bg: "rgba(248,81,73,.09)" },
      m.approvedRoots.length
        ? {
            label: `${m.approvedRoots.length} approved root${m.approvedRoots.length === 1 ? "" : "s"}`,
            fg: "#9bbef0",
            bd: "#2c4a72",
            bg: "rgba(68,147,248,.09)",
          }
        : null,
    ].filter(Boolean);
    const loadColor = m.load > 0.8 ? C.red : m.load > 0.55 ? C.amber : C.green;
    const diagnostics = m.diagnostics;
    const diagnosticText = diagnostics
      ? [
          `CPU ${diagnostics.cpuPercent}%`,
          `RAM ${diagnostics.memoryPercent}%`,
          diagnostics.diskUsedPercent === undefined
            ? `${diagnostics.diskAvailableGb} GB free`
            : `disk ${diagnostics.diskUsedPercent}%`,
          diagnostics.daemonRssBytes === undefined
            ? ""
            : `daemon ${Math.round(diagnostics.daemonRssBytes / 1024 ** 2)} MB`,
        ]
          .filter(Boolean)
          .join(" · ")
      : "";
    const isLocal = m.local;
    const isPaired = m.pairingState === "paired";
    let action: () => void,
      btnLabel: string,
      btnBg = "#161619",
      btnBorder = "#26262d",
      btnFg = "#cfcfd6",
      showLoad = true,
      showHint = false,
      hint = "",
      hintColor = "#7a7a83";
    if (m.status === "live") {
      btnLabel = "Connect";
      action = () => openSessionsForHost(m.id);
    } else if (m.status === "flaky") {
      btnLabel = "Connect";
      action = () => openSessionsForHost(m.id);
    } else if (m.status === "offline") {
      btnLabel = "Retry";
      showLoad = false;
      showHint = true;
      hint = actionError || `last seen ${m.lastSeen} ago`;
      hintColor = actionError ? C.red : "#cf6f6a";
      action = () => {
        retryMachine(m.id);
      };
    } else {
      btnLabel = "Run setup";
      btnBg = "#ECECEF";
      btnBorder = "#ECECEF";
      btnFg = "#0b0b0d";
      showLoad = false;
      showHint = true;
      hint = "no setup yet";
      action = () => runSetup(m.id);
    }
    return {
      id: m.id,
      name: m.name,
      addr: m.addr,
      os: m.os,
      status: m.status,
      local: isLocal,
      dot: map.dot,
      glow: map.dot + "66",
      border: map.border,
      op: m.status === "offline" ? ".62" : "1",
      dotAnim: m.status === "live" ? "animation:dotLive 2s ease-in-out infinite;" : "",
      statusLabel: map.label,
      statusFg: map.fg,
      statusBg: map.bg,
      tools,
      trustBadges,
      showLoad,
      sessionCount: m.sessions,
      load: m.load,
      sessText: m.sessions + " session" + (m.sessions === 1 ? "" : "s"),
      loadText: Math.round(m.load * 100) + "%",
      loadW: Math.round(m.load * 100) + "%",
      loadColor,
      diagnosticText,
      showHint,
      hint,
      hintColor,
      localText: isLocal ? "controller host" : "",
      btnLabel,
      btnBg,
      btnBorder,
      btnFg,
      action,
      edit: () => openEditMachine(m.id),
      update: () => runUpdate(m.id),
      restartDaemon: () => restartMachineDaemon(m.id),
      manualPair: () => openManualPairMachine(m.id),
      // The controller host is editable too. Its approved roots decide which
      // projects can be added here, and it is the one machine whose settings
      // used to be reachable only by restarting the daemon with a different
      // environment.
      showEdit: true,
      showPair: !isLocal && !isPaired,
      showUpdate: !isLocal && m.status !== "new" && updateAvailable,
      showRestartDaemon: !isLocal && isPaired && (m.status === "live" || m.status === "flaky"),
      updateLabel: updateAvailable ? "Update now" : "Update",
      releaseText: m.release?.id ?? "not installed",
      releaseTitle: m.release
        ? `daemon ${m.release.id}\nversion ${m.release.version}\ngit ${m.release.gitSha}`
        : "daemon not installed",
      releaseColor: updateAvailable ? C.amber : "#7a7a83",
    };
  });
  const liveCount = machines.filter((m) => m.status === "live").length;
  const fleetSummary =
    machines.length +
    " machines · " +
    liveCount +
    " live · " +
    machines.filter((m) => m.status === "new").length +
    " awaiting setup";
  const selfHost = hosts.find((host) => host.reachableVia === "local") ?? hosts[0];
  const selfMachine = machines.find((machine) => machine.id === selfHost?.id);
  const selfStatus = selfMachine?.status ?? "offline";
  const daemonStatusMap = {
    live: { label: "daemon connected", dot: C.green, fg: "#7a7a83", anim: true },
    flaky: { label: "daemon flaky", dot: C.amber, fg: "#e8c06a", anim: false },
    offline: { label: "daemon offline", dot: C.red, fg: "#e88a85", anim: false },
    new: { label: "daemon setup", dot: C.gray, fg: "#b6b6bf", anim: false },
  }[selfStatus];
  const daemonPill = {
    status: selfStatus,
    label: daemonStatusMap.label,
    dot: daemonStatusMap.dot,
    fg: daemonStatusMap.fg,
    address: selfMachine?.addr ?? "unknown",
    title: selfMachine ? `${selfMachine.name} · ${selfMachine.addr}` : "daemon status unknown",
    dotStyle: `width:7px; height:7px; border-radius:50%; background:${daemonStatusMap.dot}; ${
      daemonStatusMap.anim ? "animation:dotLive 2s ease-in-out infinite;" : ""
    }`,
  };

  return { machineRows, liveCount, fleetSummary, daemonPill };
}
