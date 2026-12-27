import React from "react";
import { createRoot } from "react-dom/client";
import type { HostRecord } from "@agent-canvas/shared";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import { VStack } from "@astryxdesign/core/Stack";
import { CodexRuntimePanel } from "./CodexRuntimePanel";

const hosts: HostRecord[] = [
  ["local", "MacBook Pro"],
  ["mini", "Mac Mini"],
  ["old", "Old host"],
].map(([id, name]) => ({
  id: id!,
  name: name!,
  address: "http://127.0.0.1",
  daemonVersion: "test",
  capabilities:
    id === "old"
      ? []
      : [{ id: "provider.codex-runtime.v1", label: "Codex runtime", available: true }],
  reachableVia: id === "local" ? "local" : "ssh",
  status: "online",
  lastSeen: new Date().toISOString(),
}));
createRoot(document.getElementById("root")!).render(
  <VStack padding={4}>
    <CodexRuntimePanel hosts={hosts} />
  </VStack>,
);
