import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Center } from "@astryxdesign/core/Center";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import { harnessOutputActive, harnessOutputDone } from "./harness-output-model";

/* eslint-disable @typescript-eslint/no-explicit-any */

type CanvasNodeCardBodyOptions = {
  n: any;
  stop: (event: any) => void;
};

export function CanvasNodeCardBody({ n, stop }: CanvasNodeCardBodyOptions) {
  return (
    <VStack className="canvas-node-card-body-astryx" gap={2}>
      {n.isReport && (
        <VStack gap={2}>
          <HStack className="canvas-report-bars-astryx" gap={1} vAlign="end">
            {n.bars.map((bar: any, index: number) => (
              <span
                aria-hidden="true"
                className="canvas-report-bar-astryx"
                key={index}
                style={{ height: bar.h }}
              />
            ))}
          </HStack>
          <Text type="supporting" color="secondary">
            {n.sub}
          </Text>
        </VStack>
      )}

      {n.isSource && !n.isImage && (
        <VStack gap={2}>
          <HStack gap={1} vAlign="center" wrap="wrap">
            <Token label={n.sourceCaptureMode || "captured"} color="blue" size="sm" />
            <Token label={n.sourceSensitivity || "internal"} color="gray" size="sm" />
            <StackItem size="fill" />
            <Text type="supporting" color="secondary">
              {n.sourceRevisionPolicy || "follow current"} · rev {n.sourceRevisionLabel}
            </Text>
          </HStack>
          <Text className="canvas-node-clamp-two-astryx" type="body" color="secondary">
            {n.sub}
          </Text>
          <HStack gap={1} wrap="wrap">
            <Text type="supporting" color="secondary">
              {n.sourceConnectionLabel || "Source"} · {n.sourceFileFamily} · {n.sourceFileCount}{" "}
              file
              {n.sourceFileCount === 1 ? "" : "s"}
            </Text>
          </HStack>
          <HStack gap={2} vAlign="center" wrap="wrap">
            <StatusDot
              label={n.sourceProcessingState || n.sourceState || "processing"}
              variant={n.sourceState.includes("ready") ? "success" : "warning"}
            />
            <Text type="supporting" color="secondary">
              {n.sourceProcessingState || n.sourceState || "processing"}
            </Text>
            {n.sourceOriginAvailability && n.sourceOriginAvailability !== "ready" && (
              <Token label={`origin ${n.sourceOriginAvailability}`} color="yellow" size="sm" />
            )}
            {n.sourceNewerRevisionAvailable && (
              <Token label="newer revision available" color="yellow" size="sm" />
            )}
          </HStack>
        </VStack>
      )}

      {n.isData && !n.isSource && (
        <HStack gap={2} vAlign="center">
          <Center className="canvas-data-icon-astryx">
            <DatabaseGlyph />
          </Center>
          <VStack gap={1}>
            <Text type="body">{n.sub}</Text>
            <Text type="supporting" color="secondary">
              {n.dataMeta}
            </Text>
          </VStack>
          <StackItem size="fill" />
          <Button
            isDisabled
            label="Not connected"
            onMouseDown={stop}
            size="sm"
            tooltip="Connect a captured source from the Sources picker"
            variant="secondary"
          />
        </HStack>
      )}

      {n.isAgentTask && (
        <VStack gap={2}>
          <Card padding={2} variant="muted">
            <HStack gap={2} vAlign="center">
              <StatusDot label="Agent task ready" variant="accent" isPulsing />
              <VStack gap={1}>
                <Text type="body" weight="semibold">
                  Agent task
                </Text>
                <Text type="supporting" color="secondary">
                  Context ready · ready to review
                </Text>
              </VStack>
            </HStack>
          </Card>
          <Text className="canvas-node-clamp-two-astryx" type="body" color="secondary">
            {n.sub}
          </Text>
        </VStack>
      )}

      {n.isSession && n.liveSourceCount > 0 && (
        <Token
          label={`${n.liveSourceCount} live source${n.liveSourceCount === 1 ? "" : "s"}`}
          color="blue"
          size="sm"
        />
      )}

      {n.harnessOutput?.kind === "checklist" && (
        <VStack gap={2}>
          {n.harnessOutput.steps.slice(0, 3).map((step: any, index: number) => {
            const done = harnessOutputDone(step.status);
            const active = harnessOutputActive(step.status);
            return (
              <HStack gap={2} key={index} vAlign="center">
                <StatusDot
                  label={step.status}
                  variant={done ? "success" : active ? "accent" : "neutral"}
                  isPulsing={active}
                />
                <Text
                  className={`canvas-node-ellipsis-astryx${done ? " canvas-node-done-astryx" : ""}`}
                  type="body"
                  color={done ? "secondary" : "primary"}
                >
                  {step.text}
                </Text>
              </HStack>
            );
          })}
          {n.harnessOutput.steps.length > 3 && (
            <Text type="supporting" color="secondary">
              +{n.harnessOutput.steps.length - 3} more · rev {n.harnessOutput.revision}
            </Text>
          )}
        </VStack>
      )}

      {n.harnessOutput?.kind === "document" && (
        <Text className="canvas-node-document-astryx" type="body" color="secondary">
          {n.harnessOutput.text}
        </Text>
      )}

      {n.harnessOutput?.kind === "artifact" && (
        <VStack gap={2}>
          <Token label={n.harnessOutput.state} color="yellow" size="sm" />
          <Text className="canvas-node-ellipsis-astryx" type="supporting" color="secondary">
            {n.harnessOutput.url || n.harnessOutput.filePath}
          </Text>
        </VStack>
      )}

      {n.harnessOutput?.kind === "task" && (
        <VStack gap={2}>
          <HStack gap={2} vAlign="center">
            <StatusDot
              label={n.harnessOutput.state}
              variant={
                harnessOutputDone(n.harnessOutput.state)
                  ? "success"
                  : harnessOutputActive(n.harnessOutput.state)
                    ? "accent"
                    : "warning"
              }
              isPulsing={harnessOutputActive(n.harnessOutput.state)}
            />
            <Text className="canvas-node-ellipsis-astryx" type="body">
              {n.harnessOutput.subject || `Claude task ${n.harnessOutput.taskId}`}
            </Text>
          </HStack>
          <Text className="canvas-node-clamp-two-astryx" type="supporting" color="secondary">
            {n.harnessOutput.activeForm || n.harnessOutput.description || n.harnessOutput.state}
          </Text>
        </VStack>
      )}

      {n.isText && !n.harnessOutput && (
        <VStack gap={2}>
          {n.expanded && (
            <Text className="canvas-node-expanded-copy-astryx" type="body" color="secondary">
              {n.sub}
            </Text>
          )}
          {n.collapsed && (
            <Text className="canvas-node-clamp-three-astryx" type="body" color="secondary">
              {n.sub}
            </Text>
          )}
          {n.isLong && (
            <Button
              label={n.moreLabel}
              onClick={n.onToggleExpand}
              onMouseDown={stop}
              size="sm"
              variant="ghost"
            />
          )}
          {n.hasMention && (
            <HStack gap={1} wrap="wrap">
              {n.mentions.map((mention: any, index: number) => (
                <Token key={index} label={`@${mention.label}`} color="blue" size="sm" />
              ))}
            </HStack>
          )}
        </VStack>
      )}
    </VStack>
  );
}

function DatabaseGlyph() {
  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18">
      <ellipse cx="9" cy="4" rx="6" ry="2.4" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M3 4v10c0 1.3 2.7 2.4 6 2.4s6-1.1 6-2.4V4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
      />
      <path
        d="M3 9c0 1.3 2.7 2.4 6 2.4s6-1.1 6-2.4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
      />
    </svg>
  );
}
