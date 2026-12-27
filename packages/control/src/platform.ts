import { fetchResourceDownload } from "./file-preview/resource-download";

/** Presentation-only native bridge. Domain actions remain daemon requests. */
export type DesktopNavigation =
  | "new-session"
  | "search"
  | "settings"
  | "sessions"
  | "projects"
  | "workflows"
  | "automations"
  | "canvas"
  | "fleet"
  | "sources"
  | "library"
  | "insights";
export type DesktopRuntimeStatus = {
  development: boolean;
  phase: "ready" | "stopped" | "starting" | "incompatible";
  message: string;
  controlUrl: string;
  appVersion: string;
  runtimeVersion: string | null;
  canInitialize: boolean;
  updatesAvailable: boolean;
  updateMessage?: string | null;
};
export type NativeSpeechEvent = {
  id: string;
  kind: "start" | "end" | "pause" | "resume" | "cancel";
};
export type NativeSpeechVoice = { uri: string; label: string; isDefault: boolean };
export type NativeTerminalEvent =
  | {
      sessionId: string;
      action: "geometry";
      cols: number;
      rows: number;
      visible: boolean;
      focused: boolean;
    }
  | {
      sessionId: string;
      action: "closed" | "focus" | "session-list" | "zoom-reset" | "zoom-in" | "zoom-out";
    };

type NativeBridge = {
  core: { invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> };
  event: { listen<T>(name: string, handler: (event: { payload: T }) => void): Promise<() => void> };
};
let nativeNotificationsOwned = false;

function bridge(): NativeBridge | undefined {
  return (globalThis as typeof globalThis & { __TAURI__?: NativeBridge }).__TAURI__;
}

export function isDesktop() {
  return Boolean(bridge());
}

export function desktopInvoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const native = bridge();
  if (!native) return Promise.reject(new Error("This action is available in the desktop app."));
  return native.core.invoke<T>(command, args);
}

export async function writeClipboardText(text: string): Promise<void> {
  if (isDesktop()) return desktopInvoke<void>("desktop_write_clipboard", { text });
  return navigator.clipboard.writeText(text);
}

export const platform = {
  async onNativeTerminalEvent(handler: (event: NativeTerminalEvent) => void) {
    return (
      bridge()?.event.listen<NativeTerminalEvent>("desktop:native-terminal-event", (event) =>
        handler(event.payload),
      ) ?? (() => {})
    );
  },
  async onDesktopActivity(handler: (activity: { visible: boolean; focused: boolean }) => void) {
    return (
      bridge()?.event.listen<{ visible: boolean; focused: boolean }>(
        "desktop:activity",
        ({ payload }) => handler(payload),
      ) ?? (() => {})
    );
  },
  async syncNativeNotifications(enabled?: boolean) {
    if (!isDesktop()) return;
    await desktopInvoke("desktop_set_notifications", {
      enabled: enabled ?? this.notificationsEnabled(),
    });
    nativeNotificationsOwned = true;
  },
  async confirm(message: string): Promise<boolean> {
    if (!isDesktop()) return window.confirm(message);
    const answer = await desktopInvoke<string>("plugin:dialog|message", {
      title: "Agent Canvas",
      message,
      kind: "warning",
      buttons: "OkCancel",
    });
    return answer === "Ok";
  },
  async alert(message: string): Promise<void> {
    if (!isDesktop()) return window.alert(message);
    await desktopInvoke("plugin:dialog|message", {
      title: "Agent Canvas",
      message,
      kind: "info",
      buttons: "Ok",
    });
  },
  async downloadResource(href: string, fileName: string, signal?: AbortSignal) {
    const blob = await fetchResourceDownload(href, window.location.origin, { signal });
    signal?.throwIfAborted();
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = fileName;
    document.body.append(anchor);
    try {
      anchor.click();
    } finally {
      anchor.remove();
      // WebKit consumes the object URL asynchronously after click returns.
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }
  },
  speech: {
    voices: () => desktopInvoke<NativeSpeechVoice[]>("desktop_speech_voices"),
    speak: (request: { id: string; text: string; voice: string; rate: number; volume: number }) =>
      desktopInvoke<void>("desktop_speech_speak", request),
    control: (id: string, action: "pause" | "resume" | "cancel") =>
      desktopInvoke<void>("desktop_speech_control", { id, action }),
    listen: (handler: (event: NativeSpeechEvent) => void) =>
      bridge()!.event.listen<NativeSpeechEvent>("desktop:speech", ({ payload }) =>
        handler(payload),
      ),
    prepareWhisper: () => desktopInvoke<void>("desktop_whisper_prepare"),
    onWhisperDownload: (handler: (progress: { loaded: number; total: number }) => void) =>
      bridge()!.event.listen<{ loaded: number; total: number }>(
        "desktop:whisper-progress",
        ({ payload }) => handler(payload),
      ),
    prepareKokoro: (device: "webgpu" | "wasm", voice: string) =>
      desktopInvoke<void>("desktop_kokoro_prepare", { device, voice }),
    onDownload: (handler: (progress: { loaded: number; total: number }) => void) =>
      bridge()!.event.listen<{ loaded: number; total: number }>(
        "desktop:kokoro-progress",
        ({ payload }) => handler(payload),
      ),
  },
  async openExternal(value: string) {
    const url = new URL(value, window.location.href);
    if (!["https:", "http:", "mailto:"].includes(url.protocol))
      throw new Error("This link cannot be opened externally.");
    if (isDesktop()) return desktopInvoke<void>("plugin:opener|open_url", { url: url.href });
    window.open(url.href, "_blank", "noopener,noreferrer");
  },
  async openApproval(value: string) {
    const url = new URL(value, window.location.href);
    const allowed = new Set([
      "view",
      "settings",
      "authorizationRequestId",
      "credentialBackendSetupRequestId",
    ]);
    const settings = url.searchParams.get("settings");
    if (
      url.origin !== window.location.origin ||
      url.pathname !== "/" ||
      url.username ||
      url.password ||
      url.hash ||
      [...url.searchParams].some(
        ([key, value]) =>
          !allowed.has(key) ||
          !value.trim() ||
          value.length > 256 ||
          url.searchParams.getAll(key).length !== 1,
      ) ||
      url.searchParams.get("view") !== "sources" ||
      (settings !== null && settings !== "connections" && settings !== "credentials")
    )
      throw new Error("Approval handoffs must use the local control page.");
    await this.openExternal(url.href);
  },
  async chooseDirectory(): Promise<string | null> {
    if (!isDesktop()) return null;
    return desktopInvoke<string | null>("plugin:dialog|open", {
      options: { directory: true, multiple: false, title: "Choose a project directory" },
    });
  },
  async checkForUpdates() {
    return desktopInvoke<void>("desktop_check_updates");
  },
  async setLaunchAtLogin(enabled: boolean) {
    return desktopInvoke<void>("desktop_set_login", { enabled });
  },
  async enableNotifications() {
    if (isDesktop()) await desktopInvoke<void>("desktop_enable_notifications");
    else if ((await Notification.requestPermission()) !== "granted")
      throw new Error("Notifications were not enabled.");
    await this.syncNativeNotifications(true);
    localStorage.setItem("agent-canvas.notifications", "enabled");
  },
  notificationsEnabled() {
    try {
      return localStorage.getItem("agent-canvas.notifications") === "enabled";
    } catch {
      return false;
    }
  },
  async disableNotifications() {
    await this.syncNativeNotifications(false);
    localStorage.setItem("agent-canvas.notifications", "disabled");
  },
  async notifySession(sessionId: string, title: string) {
    // Native monitoring owns desktop attention, including while React sleeps.
    if (isDesktop() && nativeNotificationsOwned) return;
    if (localStorage.getItem("agent-canvas.notifications") !== "enabled" || document.hasFocus())
      return;
    if (isDesktop())
      await desktopInvoke<void>("desktop_notify_session", {
        sessionId,
        title: title.slice(0, 128),
      });
    else if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      const notification = new Notification(title, {
        body: "This session needs your attention.",
        tag: sessionId,
      });
      notification.onclick = () => {
        window.focus();
        window.dispatchEvent(new CustomEvent("workspace:open-session", { detail: sessionId }));
        notification.close();
      };
    }
  },
  async onSessionOpen(handler: (sessionId: string) => void): Promise<() => void> {
    if (isDesktop()) {
      const off = await bridge()!.event.listen<string>("desktop:open-session", ({ payload }) => {
        void desktopInvoke("desktop_pending_session");
        handler(payload);
      });
      const pending = await desktopInvoke<string | null>("desktop_pending_session");
      if (pending) handler(pending);
      return off;
    }
    const listener = (event: Event) => handler((event as CustomEvent<string>).detail);
    window.addEventListener("workspace:open-session", listener);
    return () => window.removeEventListener("workspace:open-session", listener);
  },
  async onNavigation(handler: (destination: DesktopNavigation) => void): Promise<() => void> {
    return (
      bridge()?.event.listen<DesktopNavigation>("desktop:navigate", ({ payload }) =>
        handler(payload),
      ) ?? (() => undefined)
    );
  },
  /** Intercept links, not arbitrary window.open, so file preview flows retain their semantics. */
  installExternalLinkHandler() {
    if (!isDesktop()) return () => undefined;
    const onClick = (event: MouseEvent) => {
      const anchor = (event.target as Element | null)?.closest?.(
        "a[href]",
      ) as HTMLAnchorElement | null;
      if (!anchor || event.defaultPrevented || anchor.hasAttribute("download")) return;
      const url = new URL(anchor.href, window.location.href);
      if (url.origin === window.location.origin && anchor.target !== "_blank") return;
      if (!["http:", "https:", "mailto:"].includes(url.protocol)) return;
      event.preventDefault();
      void platform.openExternal(url.href).catch(() => undefined);
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  },
};
