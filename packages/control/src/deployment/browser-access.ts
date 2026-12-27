import type { BrowserSessionSnapshot } from "@agent-canvas/shared";

let session: BrowserSessionSnapshot | undefined;
export function browserSession() {
  return session;
}
export function isBrowserPilot() {
  return session?.browser === true;
}
export function clearBrowserMemberCache() {
  try {
    for (const key of Object.keys(localStorage))
      if (key.startsWith("agent-canvas") || key.startsWith("agentCanvas"))
        localStorage.removeItem(key);
    sessionStorage.clear();
  } catch {
    /* Storage may be disabled. */
  }
}
export function setBrowserSession(next: BrowserSessionSnapshot) {
  try {
    const previous = localStorage.getItem("agent-canvas.browser-member");
    if (previous !== (next.member?.id ?? "")) clearBrowserMemberCache();
    if (next.member) localStorage.setItem("agent-canvas.browser-member", next.member.id);
  } catch {
    /* Storage may be disabled. */
  }
  session = next;
}
export async function browserLogout() {
  const response = await fetch("/auth/logout", {
    method: "POST",
    headers: { "x-agent-canvas-csrf": session?.csrfToken ?? "" },
  });
  if (!response.ok && response.status !== 401)
    throw new Error("Sign-out could not complete. Try again.");
  clearBrowserMemberCache();
  window.location.assign("/");
}
