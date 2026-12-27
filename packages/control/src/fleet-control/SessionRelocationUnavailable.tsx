import { Banner } from "@astryxdesign/core/Banner";
import { VStack } from "@astryxdesign/core/Stack";

/* eslint-disable @typescript-eslint/no-explicit-any */

export function SessionRelocationUnavailable({ sel }: { sel: any }) {
  const relocation = sel.relocation;
  const description = [
    relocation?.routeLabel ? `Moving ${relocation.routeLabel} · ${relocation.phaseLabel}.` : "",
    "Input and session-changing actions are temporarily unavailable.",
    relocation?.operation?.message ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <VStack className="session-relocation-unavailable-astryx" gap={0}>
      <Banner
        container="section"
        status="warning"
        title="Session is moving"
        description={description}
      />
    </VStack>
  );
}
