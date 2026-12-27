import { desktopInvoke, isDesktop, platform } from "./platform";

type Activity = { visible: boolean; focused: boolean };
let visible = true;
let holds = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());
export const desktopActivityVisible = () => visible || holds > 0;
export const subscribeDesktopActivity = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Explicit audio playback/auto-speak must survive hiding the workspace. */
export function holdDesktopActivity() {
  holds += 1;
  emit();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds -= 1;
    emit();
  };
}

export function installDesktopActivity() {
  if (!isDesktop()) return () => {};
  let disposed = false;
  let off: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  let revision = 0;
  let query = 0;
  const foreground = () =>
    typeof document !== "undefined" &&
    document.visibilityState === "visible" &&
    document.hasFocus();
  const apply = (state: Activity) => {
    if (disposed) return;
    revision += 1;
    clearTimeout(timer);
    if (state.visible || foreground()) {
      visible = true;
      emit();
    } else {
      // Allow short window switches and pending draft autosaves to settle.
      timer = setTimeout(() => {
        // A delayed occlusion event must not hide an already-focused workspace.
        visible = foreground();
        emit();
      }, 2_000);
    }
  };
  const refresh = async () => {
    const currentQuery = ++query;
    const before = revision;
    const state = await desktopInvoke<Activity>("desktop_activity");
    if (!disposed && currentQuery === query && revision === before) apply(state);
  };
  const resume = () => {
    if (disposed) return;
    // WebKit can suspend delivery of native events while a window is obscured.
    // Wake immediately, then reconcile without waiting for another native event.
    apply({ visible: true, focused: true });
    void refresh().catch(() => {});
  };
  const visibilityChanged = () => {
    if (document.visibilityState === "visible") resume();
  };
  // Do not suspend React until the native shell has accepted notification ownership.
  void platform
    .syncNativeNotifications()
    .then(() => platform.onDesktopActivity(apply))
    .then(async (unsubscribe) => {
      if (disposed) {
        unsubscribe();
        return;
      }
      off = unsubscribe;
      if (typeof window !== "undefined") {
        window.addEventListener("focus", resume);
        window.addEventListener("pageshow", resume);
        document.addEventListener("visibilitychange", visibilityChanged);
      }
      // Reconcile missed occlusion events even when uncovering a window does not
      // focus it. This effect lives outside the suspended React Activity tree.
      poll = setInterval(() => void refresh().catch(() => {}), 10_000);
      await refresh();
    })
    .catch(() => {
      /* Older native shells keep foreground behaviour. */
    });
  return () => {
    disposed = true;
    off?.();
    clearTimeout(timer);
    clearInterval(poll);
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", resume);
      window.removeEventListener("pageshow", resume);
      document.removeEventListener("visibilitychange", visibilityChanged);
    }
    visible = true;
    emit();
  };
}
