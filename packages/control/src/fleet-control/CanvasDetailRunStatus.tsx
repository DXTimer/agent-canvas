import { StatusNotice } from "../status/StatusCenter";
import { HStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";

/* eslint-disable @typescript-eslint/no-explicit-any */

type CanvasDetailRunStatusProps = {
  detail: any;
};

export function CanvasDetailRunStatus({ detail: d }: CanvasDetailRunStatusProps) {
  if (!d.canRunNode || !d.runState) return null;
  const status = /fail|error/i.test(d.runStateLabel)
    ? "error"
    : /running|pending/i.test(d.runStateLabel)
      ? "info"
      : "success";

  return (
    <>
      <StatusNotice
        source="Canvas run"
        status={status}
        title={`Run · ${d.runStateLabel}`}
        description={d.runSummary || undefined}
      />
      {(d.runChangedPaths.length > 0 || d.runArtifacts.length > 0) && (
        <HStack gap={1} wrap="wrap" vAlign="center">
          <Text type="supporting" color="secondary">
            Output
          </Text>
          {d.runChangedPaths.length > 0 && (
            <Token label={`${d.runChangedPaths.length} changed paths`} color="blue" size="sm" />
          )}
          {d.runArtifacts.length > 0 && (
            <Token label={`${d.runArtifacts.length} artifacts`} color="green" size="sm" />
          )}
        </HStack>
      )}
    </>
  );
}
