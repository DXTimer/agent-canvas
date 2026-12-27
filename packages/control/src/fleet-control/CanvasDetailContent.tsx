import { useEffect, useState } from "react";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Center } from "@astryxdesign/core/Center";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { CanvasDetailAiReview } from "./CanvasDetailAiReview";
import { CanvasDetailConnections } from "./CanvasDetailConnections";
import { CanvasDetailRunStatus } from "./CanvasDetailRunStatus";
import { CanvasHarnessOutputDetail } from "./CanvasHarnessOutputDetail";
import { CanvasSourceDetail } from "./CanvasSourceDetail";

/* eslint-disable @typescript-eslint/no-explicit-any */

type CanvasDetailContentProps = {
  detail: any;
  focusMode?: boolean;
};

export function CanvasDetailContent({ detail: d, focusMode = false }: CanvasDetailContentProps) {
  const showGenericContent = (!d.isImage || d.imageDataUrl) && !d.isAgentTask && !d.harnessOutput;

  if (focusMode && d.harnessOutput) {
    return (
      <VStack className="canvas-detail-reader-astryx" gap={0} isScrollable>
        <Center axis="horizontal" width="100%">
          <HStack
            className="canvas-detail-reader-layout-astryx"
            gap={5}
            vAlign="start"
            wrap="wrap"
            width="100%"
            maxWidth={1060}
          >
            <StackItem as="main" size="fill">
              <CanvasHarnessOutputDetail output={d.harnessOutput} focusMode />
            </StackItem>
            <StackItem as="aside" crossAlignSelf="start">
              <Card
                aria-label="Reader context and actions"
                className="canvas-detail-reader-context-astryx"
                padding={3}
                width={300}
                variant="muted"
              >
                <VStack gap={3}>
                  <Heading level={3}>Context and actions</Heading>
                  <CanvasAskAgentButton detail={d} />
                  <CanvasDetailRunStatus detail={d} />
                  <CanvasDetailAiReview detail={d} />
                  <CanvasDetailConnections detail={d} />
                  <CanvasDetailErrors detail={d} />
                </VStack>
              </Card>
            </StackItem>
          </HStack>
        </Center>
      </VStack>
    );
  }

  return (
    <VStack className="canvas-detail-content-astryx" gap={4} isScrollable>
      {d.harnessOutput && <CanvasHarnessOutputDetail output={d.harnessOutput} />}
      {showGenericContent && (
        <VStack gap={2}>
          <Heading level={3}>{d.isImage ? "Prompt" : "Content"}</Heading>
          <Card padding={3} variant="muted">
            <Text className="canvas-detail-copy-astryx" type="body">
              {d.body}
            </Text>
          </Card>
        </VStack>
      )}
      {d.isData && (
        <Text type="supporting" color="secondary">
          {d.meta}
        </Text>
      )}
      <CanvasSourceDetail detail={d} />
      {d.isImage && d.imageDataUrl && (
        <VStack gap={3}>
          <img className="canvas-detail-image-astryx" src={d.imageDataUrl} alt={d.imageAltText} />
          <CanvasImageAltTextInput onSave={d.onImageAltTextChange} value={d.imageAltText} />
        </VStack>
      )}
      {d.isImage && !d.imageDataUrl && (
        <TextArea
          label="Image prompt"
          value={d.imagePrompt}
          onChange={d.onImagePromptChange}
          placeholder="Describe the image to generate"
          rows={5}
          width="100%"
        />
      )}
      {d.isAgentTask && (
        <TextArea
          label="Agent guidance"
          value={d.agentObjective}
          onChange={d.onAgentObjectiveChange}
          placeholder="Tell the agent what to do with the connected context"
          rows={6}
          width="100%"
        />
      )}
      <CanvasAskAgentButton detail={d} />
      <CanvasDetailRunStatus detail={d} />
      <CanvasDetailAiReview detail={d} />
      <CanvasDetailConnections detail={d} />
      <CanvasDetailErrors detail={d} />
    </VStack>
  );
}

function CanvasImageAltTextInput({
  value,
  onSave,
}: {
  value: string;
  onSave: (value: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const save = () => {
    const next = imageAltTextSaveValue(value, draft);
    if (next !== undefined) onSave(next);
  };
  return (
    <TextInput
      label="Image description"
      value={draft}
      onBlur={save}
      onChange={setDraft}
      onKeyDown={(event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        event.currentTarget.blur();
      }}
      width="100%"
    />
  );
}

export function imageAltTextSaveValue(persisted: string, draft: string): string | undefined {
  return draft === persisted ? undefined : draft;
}

function CanvasAskAgentButton({ detail: d }: { detail: any }) {
  if (!d.canAskAgent) return null;
  return (
    <Button
      label={d.askAgentLabel}
      tooltip={d.askAgentHelp}
      variant="secondary"
      width="100%"
      onClick={d.onAskAgent}
    />
  );
}

function CanvasDetailErrors({ detail: d }: { detail: any }) {
  const errors = [
    ["Could not start with context", d.composeError],
    ["Node run failed", d.runError],
    ["AI review failed", d.askAiError],
  ].filter((entry): entry is [string, string] => Boolean(entry[1]));

  if (!errors.length) return null;
  return (
    <>
      {errors.map(([title, description]) => (
        <StatusNotice
          key={title}
          source="Canvas"
          status="error"
          title={title}
          description={description}
        />
      ))}
    </>
  );
}
