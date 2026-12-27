import React from "react";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";

export function ProviderDiagnostics({ value }: { value: unknown }) {
  if (!value || typeof value !== "object") return null;
  const diagnostics = value as Record<string, unknown>;
  const count = (key: string) =>
    typeof diagnostics[key] === "number" && Number.isFinite(diagnostics[key])
      ? Math.max(0, diagnostics[key] as number)
      : 0;
  const counts = [
    ["decodeFailures", "Decode failures"],
    ["unknownEvents", "Unknown events"],
    ["malformedFrames", "Malformed frames"],
    ["timeouts", "Timeouts"],
    ["transportFailures", "Connection failures"],
    ["lifecycleFailures", "Recorded lifecycle failures"],
  ] as const;
  const uncertain = Array.isArray(diagnostics.uncertain) ? diagnostics.uncertain.slice(0, 20) : [];
  const total = counts.reduce((sum, [key]) => sum + count(key), 0) + uncertain.length;
  const runtime = diagnostics.codexRuntime as
    | { version?: string; executable?: string; source?: string }
    | undefined;
  if (!total && !runtime) return null;
  const samples = [
    ...uncertain.map((sample) => ({ kind: "Uncertain", sample })),
    ...(Array.isArray(diagnostics.pending)
      ? diagnostics.pending.slice(0, 20).map((sample) => ({ kind: "Pending", sample }))
      : []),
  ];
  const label = (value: unknown) => (typeof value === "string" ? value.slice(0, 160) : undefined);
  return (
    <Collapsible trigger={`Provider diagnostics (${total})`} defaultIsOpen={false}>
      <VStack gap={1}>
        {runtime && (
          <Text type="supporting">
            Running Codex {runtime.version ?? "unknown"} · {runtime.source ?? "unknown ownership"} ·{" "}
            {runtime.executable}
          </Text>
        )}
        {counts
          .filter(([key]) => count(key) > 0)
          .map(([key, title]) => (
            <HStack key={key} gap={2}>
              <Text type="label">{title}</Text>
              <Text type="supporting">{count(key)}</Text>
            </HStack>
          ))}
        <Text type="supporting">
          {count("pendingCount")} pending · oldest {Math.round(count("oldestPendingAgeMs") / 1000)}{" "}
          seconds
        </Text>
        {samples.map(({ kind, sample }, index) => {
          if (!sample || typeof sample !== "object") return null;
          const item = sample as Record<string, unknown>;
          return (
            <Text key={index} type="supporting">
              {kind}: {label(item.method) ?? label(item.operation) ?? "Provider request"}
              {typeof item.ageMs === "number" ? ` · ${Math.round(item.ageMs / 1000)} seconds` : ""}
            </Text>
          );
        })}
        {["lastDecodeFailure", "lastUnknownEvent", "lastFailure", "lastLifecycleFailure"].map(
          (key) => {
            const sample = diagnostics[key];
            if (!sample || typeof sample !== "object") return null;
            const item = sample as Record<string, unknown>;
            return (
              <Text key={key} type="supporting">
                {[
                  label(item.at),
                  label(item.method),
                  label(item.operation),
                  label(item.type),
                  label(item.kind),
                  label(item.name),
                  typeof item.byteLength === "number" ? `${item.byteLength} bytes` : undefined,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            );
          },
        )}
      </VStack>
    </Collapsible>
  );
}
