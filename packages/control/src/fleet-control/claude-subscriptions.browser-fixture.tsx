import React from "react";
import { createRoot } from "react-dom/client";
import type { HostRecord } from "@agent-canvas/shared";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import { VStack } from "@astryxdesign/core/Stack";
import { ClaudeSubscriptionsPanel } from "./ClaudeSubscriptionsPanel";

const hosts: HostRecord[] = [
  ["mini", "Mac Mini"],
  ["local", "MacBook Pro"],
  ["old", "Old host"],
].map(([id, name]) => ({
  id: id!,
  name: name!,
  address: "http://127.0.0.1",
  daemonVersion: "test",
  capabilities:
    id === "old"
      ? []
      : [
          {
            id: "provider.claude-subscriptions.v1",
            label: "Claude subscriptions",
            available: true,
          },
        ],
  status: "online",
  lastSeen: new Date().toISOString(),
}));
createRoot(document.getElementById("root")!).render(
  <VStack padding={4}>
    <ClaudeSubscriptionsPanel hosts={hosts} />
  </VStack>,
);
