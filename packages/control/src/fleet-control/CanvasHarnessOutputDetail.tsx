import type { ReactNode } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { Link } from "@astryxdesign/core/Link";
import { List, ListItem } from "@astryxdesign/core/List";
import {
  Markdown,
  type MarkdownComponents,
  type MarkdownInlinePlugin,
} from "@astryxdesign/core/Markdown";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { Token, type TokenColor } from "@astryxdesign/core/Token";
import {
  harnessDocumentBlocks,
  harnessOutputActive,
  harnessOutputDone,
  type HarnessDocumentBlock,
  type HarnessOutputView,
} from "./harness-output-model";

type CanvasHarnessOutputDetailProps = {
  output: HarnessOutputView;
  focusMode?: boolean;
};

export function CanvasHarnessOutputDetail({
  output,
  focusMode = false,
}: CanvasHarnessOutputDetailProps) {
  return (
    <article
      aria-label={`${output.label} reader`}
      className={
        focusMode ? "harness-reader-astryx harness-reader-focused-astryx" : "harness-reader-astryx"
      }
    >
      <VStack gap={focusMode ? 4 : 3}>
        <OutputChrome output={output} />
        {output.kind === "checklist" && <ChecklistReader output={output} />}
        {output.kind === "document" && (
          <DocumentReader
            text={output.text}
            label={output.label}
            sourcePath={output.sourcePath}
            focusMode={focusMode}
          />
        )}
        {output.kind === "artifact" && <ArtifactReader output={output} />}
        {output.kind === "task" && <TaskReader output={output} />}
        <Divider />
        <HStack gap={1} vAlign="center" wrap="wrap">
          <Token label={output.schema} color="gray" size="sm" />
          {output.historyCount > 0 && (
            <Text type="supporting" color="secondary">
              {output.historyCount} prior revision{output.historyCount === 1 ? "" : "s"}
            </Text>
          )}
          <StackItem size="fill" />
          {output.updatedAt && (
            <Text type="supporting" color="secondary">
              {formatDate(output.updatedAt)}
            </Text>
          )}
        </HStack>
      </VStack>
    </article>
  );
}

function OutputChrome({ output }: { output: HarnessOutputView }) {
  return (
    <HStack gap={2} vAlign="center" wrap="wrap">
      <Heading level={3}>{output.label}</Heading>
      <Token label={`Revision ${output.revision}`} color="gray" size="sm" />
      <StackItem size="fill" />
      <Token label={output.state} color={stateColor(output.state)} size="sm" />
    </HStack>
  );
}

function stateColor(state: string): TokenColor {
  if (/fail|error|blocked/i.test(state)) return "red";
  if (/running|active|progress/i.test(state)) return "blue";
  if (/done|complete|success/i.test(state)) return "green";
  if (/wait|pending|attention/i.test(state)) return "yellow";
  return "gray";
}

function ChecklistReader({
  output,
}: {
  output: Extract<HarnessOutputView, { kind: "checklist" }>;
}) {
  const completed = output.steps.filter((step) => harnessOutputDone(step.status)).length;
  const active = output.steps.filter((step) => harnessOutputActive(step.status)).length;

  return (
    <VStack gap={3}>
      <Card padding={3} variant="muted">
        <VStack gap={2}>
          <ProgressBar
            aria-label={`${output.label} completion`}
            label={`${completed}/${output.steps.length} completed`}
            value={completed}
            max={Math.max(output.steps.length, 1)}
            variant="success"
            hasValueLabel
          />
          {active > 0 && <StatusDot variant="accent" label={`${active} in progress`} isPulsing />}
        </VStack>
      </Card>
      {output.explanation && (
        <Banner status="info" title="Checklist context" description={output.explanation} />
      )}
      <List aria-label={`${output.label} steps`} hasDividers density="compact">
        {output.steps.map((step, index) => {
          const done = harnessOutputDone(step.status);
          const inProgress = harnessOutputActive(step.status);
          return (
            <ListItem
              key={index}
              aria-current={inProgress ? "step" : undefined}
              label={
                <Text className={done ? "harness-step-done-astryx" : undefined} type="body">
                  {step.text}
                </Text>
              }
              description={step.detail || undefined}
              startContent={
                <StatusDot
                  variant={done ? "success" : inProgress ? "accent" : "neutral"}
                  label={step.status}
                  isPulsing={inProgress}
                />
              }
              endContent={
                <Token
                  label={step.status}
                  color={done ? "green" : inProgress ? "blue" : "gray"}
                  size="sm"
                />
              }
            />
          );
        })}
      </List>
    </VStack>
  );
}

function DocumentReader({
  text,
  label,
  sourcePath,
  focusMode,
}: {
  text: string;
  label: string;
  sourcePath?: string;
  focusMode: boolean;
}) {
  const blocks = harnessDocumentBlocks(text);
  const markdown = exposeTaskListMarkers(text);
  const inlinePlugins: MarkdownInlinePlugin[] = [
    {
      pattern: /::harness-task-(checked|unchecked)::/g,
      render: (match) => {
        const checked = match[1] === "checked";
        return (
          <input
            aria-label={checked ? "Completed task" : "Incomplete task"}
            checked={checked}
            className="harness-task-checkbox-astryx"
            readOnly
            tabIndex={-1}
            type="checkbox"
          />
        );
      },
    },
  ];
  const headings = blocks
    .map((block, index) => ({ block, index }))
    .filter(
      (
        entry,
      ): entry is { block: Extract<HarnessDocumentBlock, { kind: "heading" }>; index: number } =>
        entry.block.kind === "heading",
    );
  const headingCursor = { current: 0 };
  const components: Partial<MarkdownComponents> = {
    heading: ({ level, children }) => {
      const heading = headings[headingCursor.current++];
      return (
        <Heading id={heading ? `harness-section-${heading.index}` : undefined} level={level}>
          {children}
        </Heading>
      );
    },
    link: ({ href, children }) => (
      <Link href={href} target={href.startsWith("#") ? undefined : "_blank"} rel="noreferrer">
        {children}
      </Link>
    ),
    image: ({ alt, src }) => (
      <Banner status="info" title="Image reference" description={alt || src || "Unlabeled image"} />
    ),
  };

  return (
    <VStack gap={3}>
      {sourcePath && <Token label={sourcePath} color="gray" size="sm" />}
      {focusMode && headings.length > 1 && (
        <Card padding={3} variant="muted">
          <VStack gap={2}>
            <Text type="supporting" weight="semibold">
              In this plan
            </Text>
            <HStack aria-label={`${label} outline`} as="nav" gap={1} wrap="wrap">
              {headings.map(({ block, index }) => (
                <Button
                  key={index}
                  label={block.text}
                  href={`#harness-section-${index}`}
                  variant="ghost"
                  size="sm"
                />
              ))}
            </HStack>
          </VStack>
        </Card>
      )}
      {blocks.length === 0 ? (
        <EmptyState isCompact title="Empty plan document" />
      ) : (
        <Card padding={focusMode ? 5 : 3}>
          <Markdown
            density={focusMode ? "default" : "compact"}
            headingLevelStart={focusMode ? 1 : 3}
            contentWidth={focusMode ? 720 : "100%"}
            autolink="gfm"
            components={components}
            inlinePlugins={inlinePlugins}
          >
            {markdown}
          </Markdown>
        </Card>
      )}
    </VStack>
  );
}

/**
 * Astryx intentionally renders a homogeneous task list as a read-only
 * CheckboxList. Preserve the same checked state in mixed bullet/task lists by
 * exposing task markers to an inline Astryx CheckboxInput plugin.
 */
function exposeTaskListMarkers(markdown: string): string {
  const lines = markdown.split("\n");
  let inFence = false;

  return lines
    .map((line) => {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
      }
      if (inFence) return line;
      return line.replace(
        /^(\s*[-+*]\s+)\[([ xX])\]\s+/,
        (_match, prefix: string, state: string) =>
          `${prefix}::harness-task-${state.toLowerCase() === "x" ? "checked" : "unchecked"}:: `,
      );
    })
    .join("\n");
}

function ArtifactReader({ output }: { output: Extract<HarnessOutputView, { kind: "artifact" }> }) {
  return (
    <VStack gap={3}>
      <Banner
        status="success"
        title="Published artifact reference"
        description={
          output.description || "The harness published an artifact reference for this session."
        }
      />
      <List hasDividers density="compact">
        <ArtifactRow label="File" value={output.filePath} />
        <ArtifactRow label="Version" value={output.version} />
        {output.url && (
          <ListItem
            label={`Open ${output.label}`}
            description={output.url}
            href={output.url}
            target="_blank"
            rel="noreferrer"
            endContent={<Text type="supporting">Open ↗</Text>}
          />
        )}
      </List>
      {output.warnings.map((warning, index) => (
        <Banner key={index} status="warning" title="Artifact warning" description={warning} />
      ))}
    </VStack>
  );
}

function TaskReader({ output }: { output: Extract<HarnessOutputView, { kind: "task" }> }) {
  return (
    <VStack gap={3}>
      <Banner
        status={harnessOutputDone(output.state) ? "success" : "info"}
        title={output.subject || `Harness task ${output.taskId}`}
        description={output.activeForm || undefined}
      />
      {output.description && (
        <Card padding={3} variant="muted">
          <Text className="harness-task-copy-astryx" type="body">
            {output.description}
          </Text>
        </Card>
      )}
      <List hasDividers density="compact">
        <ArtifactRow label="Task ID" value={output.taskId} />
        <ArtifactRow label="Owner" value={output.owner} />
        <ArtifactRow label="Blocked by" value={output.blockedBy.join(", ")} />
      </List>
    </VStack>
  );
}

function ArtifactRow({ label, value }: { label: string; value: string }): ReactNode {
  if (!value) return null;
  return <ListItem label={label} description={value} />;
}

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}
