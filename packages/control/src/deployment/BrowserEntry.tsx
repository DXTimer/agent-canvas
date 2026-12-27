import { useEffect, useState, type ReactNode } from "react";
import type { BrowserSessionSnapshot } from "@agent-canvas/shared";
import { AppShell } from "@astryxdesign/core/AppShell";
import { Button } from "@astryxdesign/core/Button";
import { VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { FleetControl } from "../fleet-control";
import { setBrowserSession } from "./browser-access";

export function BrowserEntry({ standalone }: { standalone: ReactNode }) {
  const [session, setSession] = useState<BrowserSessionSnapshot | null | undefined>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void fetch("/auth/session", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok && response.status !== 404)
          throw new Error("The browser controller is unavailable. Try connecting again.");
        const value =
          response.ok && response.headers.get("content-type")?.includes("application/json")
            ? ((await response.json()) as BrowserSessionSnapshot)
            : null;
        if (!active) return;
        if (value?.browser === true) {
          setBrowserSession(value);
          setSession(value);
        } else setSession(null);
      })
      .catch((error) => {
        if (active) setError(error.message);
      });
    return () => {
      active = false;
    };
  }, []);
  if (session === undefined)
    return (
      <AppShell contentPadding={4}>
        <VStack gap={3}>
          <Text>{error || "Connecting…"}</Text>
          {error && <Button label="Reconnect" onClick={() => window.location.reload()} />}
        </VStack>
      </AppShell>
    );
  if (session === null) return standalone;
  if (!session.authenticated) return <BrowserSignIn />;
  return <FleetControl browserMode restoreWorkspaceRoute />;
}
function BrowserSignIn() {
  const [invitation, setInvitation] = useState(
    () => new URLSearchParams(window.location.hash.slice(1)).get("invitation") ?? "",
  );
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (window.location.hash) window.history.replaceState(null, "", window.location.pathname);
  }, []);
  async function signIn() {
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/auth/google/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ invitation: invitation.trim() || undefined }),
      });
      const result = (await response.json()) as { authorizationUrl?: string; error?: string };
      if (!response.ok || !result.authorizationUrl)
        throw new Error(result.error ?? "Sign-in could not start.");
      window.location.assign(result.authorizationUrl);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
      setBusy(false);
    }
  }
  // Frame: content-only authentication page; all sizing and spacing use Astryx props.
  return (
    <AppShell contentPadding={6}>
      <VStack gap={4}>
        <Heading level={1}>Agent Canvas</Heading>
        <Text>Sign in to view shared sessions and start work on your team’s Mac Mini.</Text>
        <TextInput
          label="Invitation for your first sign-in"
          value={invitation}
          onChange={setInvitation}
          isOptional
        />
        {error && <Text role="alert">{error}</Text>}
        <Button
          label="Sign in with Google"
          variant="primary"
          isLoading={busy}
          onClick={() => void signIn()}
        />
      </VStack>
    </AppShell>
  );
}
