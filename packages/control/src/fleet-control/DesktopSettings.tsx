import { useEffect, useState } from "react";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Switch } from "@astryxdesign/core/Switch";
import { Heading, Text } from "@astryxdesign/core/Text";
import { desktopInvoke, isDesktop, platform, type DesktopRuntimeStatus } from "../platform";

const LOGIN_KEY = "agent-canvas.launch-at-login";

function readLogin() {
  try {
    return localStorage.getItem(LOGIN_KEY) === "true";
  } catch {
    return false;
  }
}

/**
 * Notifications, and in the installed app, login startup and updates. These
 * were one-way buttons ("Enable session notifications", "Start Host at login" /
 * "Disable login startup") that never showed what was currently on.
 */
export function DesktopSettings() {
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<DesktopRuntimeStatus | null>(null);
  const [notifications, setNotifications] = useState(platform.notificationsEnabled);
  const [login, setLogin] = useState(readLogin);
  useEffect(() => {
    if (!isDesktop()) return;
    let active = true;
    void desktopInvoke<DesktopRuntimeStatus>("desktop_status")
      .then((value) => {
        if (active) setStatus(value);
      })
      .catch((failure) => {
        if (active) setError(String(failure));
      });
    return () => {
      active = false;
    };
  }, []);
  const run = async (action: () => Promise<unknown>, success = "") => {
    setBusy(true);
    setMessage("");
    setError("");
    try {
      await action();
      setMessage(success);
      return true;
    } catch (failure) {
      setError(String(failure));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const installed = isDesktop() && status?.development === false;
  return (
    <VStack gap={4}>
      <Switch
        label="Notify me when a session needs me"
        description={
          isDesktop()
            ? "A system notification when a session asks for input or approval while this window is in the background."
            : "A browser notification when a session asks for input or approval while this tab is in the background. Your browser asks for permission the first time."
        }
        value={notifications}
        isDisabled={busy}
        onChange={(value) => {
          if (!value) {
            void run(() => platform.disableNotifications()).then((ok) => {
              if (ok) setNotifications(false);
            });
            return;
          }
          void run(() => platform.enableNotifications()).then((ok) => setNotifications(ok));
        }}
      />
      {isDesktop() && (
        <VStack gap={3}>
          <Heading level={3}>Desktop app</Heading>
          <Text type="supporting" color="secondary">
            {status === null
              ? "Checking the desktop connection…"
              : status.development
                ? "Development workspace: this window shares the daemon and frontend started by bun run dev. Login startup and updates are available in the installed app."
                : `Agent Canvas ${status.appVersion}. The Host keeps supervising local work after you close this window. Updates wait for local sessions and workflows to finish.`}
          </Text>
          {installed && (
            <Switch
              label="Start Agent Canvas Host at login"
              description="Keeps sessions and workflows supervised after a restart. macOS may ask you to approve it in Login Items, which can also turn it off."
              value={login}
              isDisabled={busy}
              onChange={(value) => {
                void run(
                  () => platform.setLaunchAtLogin(value),
                  value ? "Login startup enabled." : "Login startup disabled.",
                ).then((ok) => {
                  if (!ok) return;
                  setLogin(value);
                  try {
                    localStorage.setItem(LOGIN_KEY, String(value));
                  } catch {
                    /* The switch still reflects this session's choice. */
                  }
                });
              }}
            />
          )}
          <HStack gap={2} wrap="wrap">
            {installed && (
              <Button
                label="Check for updates…"
                variant="secondary"
                isDisabled={busy}
                onClick={() => void run(() => platform.checkForUpdates())}
              />
            )}
            {installed && (
              <Button
                label="Open runtime logs"
                variant="ghost"
                onClick={() => void run(() => desktopInvoke("desktop_open_logs"))}
              />
            )}
          </HStack>
        </VStack>
      )}
      {message && <StatusNotice source="Desktop settings" status="success" title={message} />}
      {error && (
        <StatusNotice
          source="Desktop settings"
          status="error"
          title="That did not work"
          description={error}
        />
      )}
    </VStack>
  );
}
