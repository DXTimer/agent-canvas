import manifest from "./upstream.json";
/** Public Tauri SDK compatibility surface. Upstream UI files stay unchanged. */
type Reply = {
  type: "skills-manager:reply" | "skills-manager:reconnected";
  id: string;
  value?: unknown;
  error?: string;
};
const waiting = new Map<
  string,
  {
    resolve(value: unknown): void;
    reject(error: Error): void;
    timer?: ReturnType<typeof setTimeout>;
  }
>();
const listeners = new Map<
  string,
  Set<(event: { event: string; payload: unknown; id: number }) => void>
>();
let sequence = 0;
window.addEventListener("message", (event: MessageEvent<Reply>) => {
  if (event.source !== window.parent || event.origin !== window.location.origin) return;
  if (event.data?.type === "skills-manager:reconnected") {
    for (const listener of listeners.get("app-files-changed") ?? [])
      listener({ event: "app-files-changed", payload: null, id: 0 });
    return;
  }
  if (event.data?.type !== "skills-manager:reply") return;
  const pending = waiting.get(event.data.id);
  if (!pending) return;
  waiting.delete(event.data.id);
  clearTimeout(pending.timer);
  if (event.data.error) pending.reject(new Error(event.data.error));
  else pending.resolve(event.data.value);
});
export function invoke<T = unknown>(
  command: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  if (window.parent === window)
    return Promise.reject(new Error("Open Skills Manager from Agent Canvas and choose a host."));
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = ["@dialog", "@confirm"].includes(command)
      ? undefined
      : setTimeout(() => {
          waiting.delete(id);
          reject(
            new Error(
              "The selected host did not respond. Refresh before retrying; the operation may have completed.",
            ),
          );
        }, 135_000);
    waiting.set(id, { resolve: (value) => resolve(value as T), reject, timer });
    window.parent.postMessage(
      { type: "skills-manager:invoke", id, command, args },
      window.location.origin,
    );
  });
}
let polling = false;
async function poll() {
  if (polling) return;
  polling = true;
  while (listeners.size) {
    try {
      const result = await invoke<{
        cursor: number;
        events: Array<{ event: string; payload: unknown; sequence: number }>;
      }>("__events", { after: sequence });
      sequence = result.cursor;
      for (const event of result.events)
        for (const listener of listeners.get(event.event) ?? [])
          listener({ ...event, id: event.sequence });
    } catch {
      /* Parent retains the view and exposes reconnect; no mutation is replayed. */
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  polling = false;
}
export async function listen<T>(
  event: string,
  callback: (event: { event: string; payload: T; id: number }) => void,
) {
  const handlers = listeners.get(event) ?? new Set();
  handlers.add(callback as never);
  listeners.set(event, handlers);
  void poll();
  return () => {
    handlers.delete(callback as never);
    if (!handlers.size) listeners.delete(event);
  };
}
export function getCurrentWindow() {
  return { startDragging: async () => {}, label: "skills-manager" };
}
export async function getVersion() {
  return manifest.version;
}
export function open(options: Record<string, unknown> = {}) {
  return invoke<string | string[] | null>("@dialog", options);
}
export function openUrl(url: string) {
  return invoke<void>("@open-url", { url });
}
export function openPath(path: string) {
  return invoke<void>("@open-path", { path });
}
export function revealItemInDir(path: string) {
  return invoke<void>("@open-path", { path });
}
export function writeText(text: string) {
  return invoke<void>("@clipboard", { text });
}
export type Update = { downloadAndInstall(): Promise<void> };
export async function check(_options?: Record<string, unknown>): Promise<Update | null> {
  throw new Error("Application updates are managed by Agent Canvas.");
}

export function confirm(message: string, options: Record<string, unknown> = {}) {
  return invoke<boolean>("@confirm", { message, ...options });
}
