import { lazy, Suspense, useEffect, useState, type ComponentType, type ReactNode } from "react";
import type { RequestSourceDerivationRequest } from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Link } from "@astryxdesign/core/Link";
import { List, ListItem } from "@astryxdesign/core/List";
import { Markdown } from "@astryxdesign/core/Markdown";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { fetchPreviewBlob, fetchPreviewText, prettyStructuredText } from "./content-loader";
import { createObjectUrlLease } from "./object-url";
import {
  createFilePreviewRendererRegistry,
  type FilePreviewRendererComponent,
  type FilePreviewRendererProps,
} from "./registry";
import type {
  ArchivePreviewModel,
  AudioPreviewModel,
  CsvPreviewModel,
  DirectoryPreviewModel,
  FilePreviewModel,
  FilePreviewFamily,
  FilePreviewResource,
  ImagePreviewModel,
  JsonPreviewModel,
  OfficePreviewModel,
  PdfPreviewModel,
  TextPreviewModel,
  UnknownPreviewModel,
  VideoPreviewModel,
} from "./types";
import { PdfJsPagePreview } from "./PdfJsPagePreview";
import { WaveSurferPreview } from "./WaveSurferPreview";
import { ResourceDownloadLink } from "./ResourceDownloadLink";

const VirtualizedDirectoryEntries = lazy(() =>
  import("./VirtualizedDirectoryEntries").then((module) => ({
    default: module.VirtualizedDirectoryEntries,
  })),
);

type RendererProps<T extends FilePreviewModel> = Omit<FilePreviewRendererProps, "model"> & {
  model: T;
};

export function ImageFilePreview(props: RendererProps<ImagePreviewModel>) {
  const { model } = props;
  return (
    <PreviewFrame {...props}>
      {model.image ? (
        <img alt={model.alt} loading="lazy" src={model.image.contentUrl} style={imageStyle} />
      ) : (
        <PreviewUnavailable
          text={
            model.requiresSanitizedDerivative
              ? "SVG preview requires a completed sanitized raster derivative."
              : "No safe image preview is available."
          }
        />
      )}
      {model.metadata && (
        <PreviewDisclosure label="Image metadata">
          <StructuredResource resource={model.metadata} />
        </PreviewDisclosure>
      )}
    </PreviewFrame>
  );
}

export function TextFilePreview(props: RendererProps<TextPreviewModel>) {
  const previewKind = props.model.markdown
    ? "markdown"
    : props.model.syntaxHint
      ? "syntax"
      : "plain";
  return (
    <PreviewFrame {...props}>
      <div data-preview-kind={previewKind}>
        {props.model.text ? (
          <RichTextResource
            markdown={props.model.markdown}
            resource={props.model.text}
            label={`Text content of ${props.model.fileName}`}
            syntaxHint={props.model.syntaxHint}
          />
        ) : (
          <PreviewUnavailable text="No bounded text representation is available." />
        )}
      </div>
    </PreviewFrame>
  );
}

export function JsonFilePreview(props: RendererProps<JsonPreviewModel>) {
  return (
    <PreviewFrame {...props}>
      {props.model.data ? (
        <StructuredResource resource={props.model.data} />
      ) : (
        <PreviewUnavailable text="No bounded JSON representation is available." />
      )}
    </PreviewFrame>
  );
}

export function CsvFilePreview(props: RendererProps<CsvPreviewModel>) {
  return (
    <PreviewFrame {...props}>
      {props.model.data ? (
        <StructuredResource resource={props.model.data} delimiter={props.model.delimiter} />
      ) : (
        <PreviewUnavailable text="No bounded table representation is available." />
      )}
    </PreviewFrame>
  );
}

export function PdfFilePreview(props: RendererProps<PdfPreviewModel>) {
  const { model } = props;
  return (
    <PreviewFrame {...props}>
      {model.pages.length > 0 ? (
        <div aria-label={`Rendered pages of ${model.fileName}`} style={pageListStyle}>
          {model.pages.map((page, index) => (
            <figure key={page.id} style={figureStyle}>
              <img
                alt={`Rendered page ${index + 1} of ${model.fileName}`}
                loading="lazy"
                src={page.contentUrl}
                style={imageStyle}
              />
              <figcaption>Page {index + 1}</figcaption>
            </figure>
          ))}
        </div>
      ) : model.primary ? (
        <PdfJsPagePreview fileName={model.fileName} url={model.primary.contentUrl} />
      ) : (
        <PreviewUnavailable text="No safely rendered PDF page is available." />
      )}
      {model.extractedText && (
        <PreviewDisclosure label="Extracted text">
          <TextResource
            resource={model.extractedText}
            label={`Extracted text of ${model.fileName}`}
          />
        </PreviewDisclosure>
      )}
      {model.metadata && (
        <PreviewDisclosure label="PDF metadata">
          <TextResource resource={model.metadata} label={`PDF metadata for ${model.fileName}`} />
        </PreviewDisclosure>
      )}
    </PreviewFrame>
  );
}

export function OfficeFilePreview(props: RendererProps<OfficePreviewModel>) {
  const { model } = props;
  const converted = usePreviewObjectUrl(model.pdfPreview);
  return (
    <PreviewFrame {...props}>
      {converted.phase === "ready" ? (
        <iframe
          aria-label={`Isolated converted PDF preview of ${model.fileName}`}
          referrerPolicy="no-referrer"
          sandbox=""
          src={converted.url}
          style={documentFrameStyle}
          title={`Converted preview of ${model.fileName}`}
        />
      ) : converted.phase === "loading" ? (
        <PreviewStatus text="Preparing the isolated converted PDF preview…" />
      ) : converted.phase === "error" ? (
        <Banner
          status="error"
          title="Converted preview unavailable"
          description={converted.message}
        />
      ) : (
        <PreviewUnavailable
          text={`No safe ${model.officeKind} preview is available. The original remains downloadable.`}
        />
      )}
      {model.extractedText && (
        <PreviewDisclosure label="Extracted text">
          <TextResource
            resource={model.extractedText}
            label={`Extracted text of ${model.fileName}`}
          />
        </PreviewDisclosure>
      )}
      {model.grid && (
        <PreviewDisclosure label="Bounded spreadsheet grid" defaultIsOpen>
          <StructuredResource resource={model.grid} delimiter="," />
        </PreviewDisclosure>
      )}
    </PreviewFrame>
  );
}

export function AudioFilePreview(props: RendererProps<AudioPreviewModel>) {
  const { model } = props;
  const transcriptId = `${domSafeId(model.fileName)}-audio-transcript-status`;
  return (
    <PreviewFrame {...props}>
      {model.audio && model.waveform && (
        <WaveSurferPreview
          audioUrl={model.audio.contentUrl}
          fileName={model.fileName}
          waveform={model.waveform}
        />
      )}
      {model.audio ? (
        <audio
          aria-describedby={transcriptId}
          aria-label={`Audio preview of ${model.fileName}`}
          controls
          preload="metadata"
          src={model.audio.contentUrl}
          style={mediaStyle}
        />
      ) : (
        <PreviewUnavailable text="This audio type is not safe for browser playback." />
      )}
      <Text id={transcriptId} type="supporting" color="secondary">
        {model.transcript ? "A transcript is available below." : "No transcript is available."}
      </Text>
      {model.transcript && (
        <TextResource resource={model.transcript} label={`Transcript of ${model.fileName}`} />
      )}
      {model.metadata && (
        <PreviewDisclosure label="Media metadata">
          <StructuredResource resource={model.metadata} />
        </PreviewDisclosure>
      )}
    </PreviewFrame>
  );
}

export function VideoFilePreview(props: RendererProps<VideoPreviewModel>) {
  const { model } = props;
  const transcriptId = `${domSafeId(model.fileName)}-video-transcript-status`;
  return (
    <PreviewFrame {...props}>
      {model.video ? (
        <video
          aria-describedby={transcriptId}
          aria-label={`Video preview of ${model.fileName}`}
          controls
          poster={model.poster?.contentUrl}
          preload="metadata"
          src={model.video.contentUrl}
          style={videoStyle}
        />
      ) : (
        <PreviewUnavailable text="This video type is not safe for browser playback." />
      )}
      <Text id={transcriptId} type="supporting" color="secondary">
        {model.transcript
          ? "A transcript is available below."
          : "No captions or transcript are available."}
      </Text>
      {model.transcript && (
        <TextResource resource={model.transcript} label={`Transcript of ${model.fileName}`} />
      )}
      {model.metadata && (
        <PreviewDisclosure label="Media metadata">
          <StructuredResource resource={model.metadata} />
        </PreviewDisclosure>
      )}
    </PreviewFrame>
  );
}

export function DirectoryFilePreview(props: RendererProps<DirectoryPreviewModel>) {
  const { model } = props;
  return (
    <PreviewFrame {...props}>
      <Text type="supporting" color="secondary">
        {model.entries.length} managed {model.entries.length === 1 ? "entry" : "entries"}
      </Text>
      {model.entries.length > 0 ? (
        model.entries.length > 50 ? (
          <Suspense
            fallback={
              <PreviewStatus ariaLabel={`Files in ${model.fileName}`} text="Preparing files…" />
            }
          >
            <VirtualizedDirectoryEntries entries={model.entries} fileName={model.fileName} />
          </Suspense>
        ) : (
          <List
            aria-label={`Files in ${model.fileName}`}
            className="file-preview-directory-list-astryx"
            density="compact"
            hasDividers
          >
            {model.entries.map((entry) => (
              <ListItem
                key={entry.resource.id}
                label={entry.path}
                description={
                  <Text type="supporting" color="secondary">
                    {entry.mediaType} · {formatBytes(entry.sizeBytes)}
                  </Text>
                }
                href={entry.resource.contentUrl}
              />
            ))}
          </List>
        )
      ) : (
        <PreviewUnavailable text="The directory has no managed entries to show." />
      )}
      {model.manifest && (
        <PreviewDisclosure label="Directory manifest">
          <StructuredResource resource={model.manifest} />
        </PreviewDisclosure>
      )}
    </PreviewFrame>
  );
}

export function ArchiveFilePreview(props: RendererProps<ArchivePreviewModel>) {
  return (
    <PreviewFrame {...props}>
      <Banner
        status="info"
        title="Inventory-only preview"
        description="Archive contents are never automatically extracted."
      />
      {props.model.inventory ? (
        <StructuredResource resource={props.model.inventory} />
      ) : (
        <PreviewUnavailable text="No bounded archive inventory is available." />
      )}
    </PreviewFrame>
  );
}

export function UnknownFilePreview(props: RendererProps<UnknownPreviewModel>) {
  return (
    <PreviewFrame {...props}>
      <PreviewUnavailable text={props.model.reason} />
      {props.model.metadata && (
        <PreviewDisclosure label="File metadata">
          <StructuredResource resource={props.model.metadata} />
        </PreviewDisclosure>
      )}
    </PreviewFrame>
  );
}

export const coreFilePreviewRendererRegistry = createFilePreviewRendererRegistry([
  { id: "core-image", family: "image", component: adaptRenderer("image", ImageFilePreview) },
  { id: "core-text", family: "text", component: adaptRenderer("text", TextFilePreview) },
  { id: "core-json", family: "json", component: adaptRenderer("json", JsonFilePreview) },
  { id: "core-csv", family: "csv", component: adaptRenderer("csv", CsvFilePreview) },
  { id: "core-pdf", family: "pdf", component: adaptRenderer("pdf", PdfFilePreview) },
  { id: "core-office", family: "office", component: adaptRenderer("office", OfficeFilePreview) },
  { id: "core-audio", family: "audio", component: adaptRenderer("audio", AudioFilePreview) },
  { id: "core-video", family: "video", component: adaptRenderer("video", VideoFilePreview) },
  {
    id: "core-directory",
    family: "directory",
    component: adaptRenderer("directory", DirectoryFilePreview),
  },
  {
    id: "core-archive",
    family: "archive",
    component: adaptRenderer("archive", ArchiveFilePreview),
  },
  {
    id: "core-unknown",
    family: "unknown",
    component: adaptRenderer("unknown", UnknownFilePreview),
  },
]);

export function FilePreviewRenderer(props: FilePreviewRendererProps) {
  const registration = coreFilePreviewRendererRegistry.resolve(props.model);
  if (!registration) return <UnknownRendererContract model={props.model} />;
  const Component = registration.component;
  return <Component {...props} />;
}

function PreviewFrame({
  model,
  onRegenerate,
  onRequestDerivation,
  children,
}: FilePreviewRendererProps & { children: ReactNode }) {
  const statusIsError = model.enhancement.phase === "failed";
  return (
    <section aria-label={model.accessibility.regionLabel} className="file-preview-frame-astryx">
      <VStack gap={3}>
        {statusIsError ? (
          <Banner
            status="error"
            title="Preview enhancement failed"
            description={model.enhancement.message}
          />
        ) : (
          <HStack aria-live="polite" gap={2} role="status" vAlign="center">
            <StatusDot
              label={model.enhancement.phase}
              variant={model.enhancement.phase === "ready" ? "success" : "neutral"}
              isPulsing={
                model.enhancement.phase === "loading" || model.enhancement.phase === "regenerating"
              }
            />
            <Text type="supporting" color="secondary">
              {model.enhancement.message}
            </Text>
          </HStack>
        )}
        <VStack className="file-preview-content-astryx" gap={3}>
          {children}
        </VStack>
        <footer>
          <HStack gap={2} wrap="wrap" vAlign="center">
            {model.download.enabled && model.download.href ? (
              <ResourceDownloadLink
                label={model.download.ariaLabel}
                fileName={model.download.fileName}
                href={model.download.href}
              >
                Download original
              </ResourceDownloadLink>
            ) : (
              <Text aria-disabled="true" type="supporting" color="disabled">
                {model.download.reason ?? "Download unavailable"}
              </Text>
            )}
            <StackItem size="fill" />
            <DerivationControls
              model={model}
              onRegenerate={onRegenerate}
              onRequestDerivation={onRequestDerivation}
            />
          </HStack>
        </footer>
      </VStack>
    </section>
  );
}

function DerivationControls({
  model,
  onRegenerate,
  onRequestDerivation,
}: FilePreviewRendererProps) {
  if (
    !model.enhancement.canRegenerate ||
    (!onRegenerate && !onRequestDerivation) ||
    model.recommendedDerivations.length === 0
  ) {
    return null;
  }
  if (!onRequestDerivation) {
    return (
      <Button
        aria-label={model.accessibility.regenerateLabel}
        label="Regenerate preview"
        onClick={onRegenerate}
        size="sm"
        variant="secondary"
      />
    );
  }
  return (
    <HStack
      aria-label={`Preview generation actions for ${model.fileName}`}
      gap={1}
      role="group"
      wrap="wrap"
    >
      {model.recommendedDerivations.map((request) => (
        <Button
          aria-label={`${processorAction(request)} for ${model.fileName}`}
          key={`${request.processor}@${request.processorVersion}:${JSON.stringify(request.configuration ?? {})}`}
          label={processorAction(request)}
          onClick={() => onRequestDerivation(request)}
          size="sm"
          variant="secondary"
        />
      ))}
    </HStack>
  );
}

function TextResource({ resource, label }: { resource: FilePreviewResource; label: string }) {
  const state = useResourceText(resource);
  if (state.phase === "loading") return <PreviewStatus text="Loading preview content…" />;
  if (state.phase === "error") {
    return (
      <Banner status="error" title="Preview content unavailable" description={state.message} />
    );
  }
  return (
    <VStack gap={2}>
      <CodeBlock aria-label={label} code={state.text} language="text" isWrapped width="100%" />
      {state.truncated && <PreviewTruncated />}
    </VStack>
  );
}

function RichTextResource({
  resource,
  label,
  markdown,
  syntaxHint,
}: {
  resource: FilePreviewResource;
  label: string;
  markdown: boolean;
  syntaxHint?: string;
}) {
  const state = useResourceText(resource);
  if (state.phase === "loading") return <PreviewStatus text="Loading preview content…" />;
  if (state.phase === "error") {
    return (
      <Banner status="error" title="Preview content unavailable" description={state.message} />
    );
  }
  return (
    <VStack gap={2}>
      {markdown ? (
        <article
          aria-label={label}
          className="file-preview-rich-text-astryx"
          data-preview-kind="markdown"
        >
          <Markdown
            components={{
              link: ({ children, href }) => (
                <Link href={href} target="_blank" rel="noreferrer noopener">
                  {children}
                </Link>
              ),
            }}
            autolink="gfm"
            contentWidth={760}
          >
            {state.text}
          </Markdown>
        </article>
      ) : (
        <CodeBlock
          aria-label={label}
          code={state.text}
          data-preview-kind={syntaxHint ? "syntax" : "plain"}
          isWrapped
          language={syntaxHint || "text"}
          width="100%"
        />
      )}
      {state.truncated && <PreviewTruncated />}
    </VStack>
  );
}

function StructuredResource({
  resource,
  delimiter,
}: {
  resource: FilePreviewResource;
  delimiter?: "," | "\t";
}) {
  const state = useResourceText(resource);
  if (state.phase === "loading") return <PreviewStatus text="Loading structured preview…" />;
  if (state.phase === "error") {
    return (
      <Banner status="error" title="Structured preview unavailable" description={state.message} />
    );
  }
  const table = tableData(state.text, delimiter);
  return (
    <>
      {table ? (
        <div className="file-preview-table-scroll-astryx">
          <table
            aria-label={`Bounded sample from ${resource.fileName}`}
            className="file-preview-table-astryx"
          >
            <thead>
              <tr>
                {table.columns.map((column, index) => (
                  <th key={`${column}-${index}`} scope="col">
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {table.columns.map((column, columnIndex) => (
                    <td key={`${column}-${columnIndex}`}>
                      {displayCell(cellValue(row, column, columnIndex))}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <CodeBlock
          aria-label={`Structured content of ${resource.fileName}`}
          code={prettyStructuredText(state.text)}
          language={delimiter ? "csv" : "json"}
          isWrapped
          width="100%"
        />
      )}
      {state.truncated && <PreviewTruncated />}
    </>
  );
}

function useResourceText(resource: FilePreviewResource) {
  const [state, setState] = useState<
    | { phase: "loading" }
    | { phase: "ready"; text: string; truncated: boolean }
    | { phase: "error"; message: string }
  >({ phase: "loading" });
  useEffect(() => {
    const controller = new AbortController();
    setState({ phase: "loading" });
    void fetchPreviewText(resource, { signal: controller.signal })
      .then((result) => setState({ phase: "ready", ...result }))
      .catch((error) => {
        if (controller.signal.aborted) return;
        setState({
          phase: "error",
          message: error instanceof Error ? error.message : "Preview content is unavailable.",
        });
      });
    return () => controller.abort();
  }, [resource]);
  return state;
}

function usePreviewObjectUrl(resource: FilePreviewResource | undefined) {
  const [state, setState] = useState<
    | { phase: "unavailable" }
    | { phase: "loading" }
    | { phase: "ready"; url: string }
    | { phase: "error"; message: string }
  >(resource ? { phase: "loading" } : { phase: "unavailable" });
  useEffect(() => {
    if (!resource) {
      setState({ phase: "unavailable" });
      return;
    }
    const controller = new AbortController();
    let lease: ReturnType<typeof createObjectUrlLease> | undefined;
    setState({ phase: "loading" });
    void fetchPreviewBlob(resource, { signal: controller.signal })
      .then((blob) => {
        if (controller.signal.aborted) return;
        lease = createObjectUrlLease(blob);
        setState({ phase: "ready", url: lease.url });
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setState({
          phase: "error",
          message:
            error instanceof Error ? error.message : "Converted document preview is unavailable.",
        });
      });
    return () => {
      controller.abort();
      lease?.revoke();
    };
  }, [resource]);
  return state;
}

function PreviewUnavailable({ text }: { text: string }) {
  return <Banner status="info" title="Preview unavailable" description={text} />;
}

function PreviewStatus({ text, ariaLabel }: { text: string; ariaLabel?: string }) {
  return (
    <HStack aria-label={ariaLabel} gap={2} role="status" vAlign="center">
      <StatusDot label={text} variant="neutral" isPulsing />
      <Text type="supporting" color="secondary">
        {text}
      </Text>
    </HStack>
  );
}

function PreviewTruncated() {
  return (
    <Text role="status" type="supporting" color="secondary">
      Preview is truncated.
    </Text>
  );
}

function PreviewDisclosure({
  label,
  defaultIsOpen = false,
  children,
}: {
  label: string;
  defaultIsOpen?: boolean;
  children: ReactNode;
}) {
  return (
    <Card padding={3} variant="muted">
      <Collapsible
        defaultIsOpen={defaultIsOpen}
        trigger={
          <Text type="label" weight="semibold">
            {label}
          </Text>
        }
      >
        {children}
      </Collapsible>
    </Card>
  );
}

function UnknownRendererContract({ model }: { model: FilePreviewModel }) {
  return (
    <section aria-label={model.accessibility.regionLabel} className="file-preview-frame-astryx">
      <VStack gap={3}>
        <Banner
          status="error"
          title="Preview renderer unavailable"
          description="No renderer is registered for this preview family."
        />
        {model.download.enabled && model.download.href && (
          <ResourceDownloadLink
            label={model.download.ariaLabel}
            fileName={model.download.fileName}
            href={model.download.href}
          >
            Download original
          </ResourceDownloadLink>
        )}
      </VStack>
    </section>
  );
}

function adaptRenderer<TFamily extends FilePreviewFamily>(
  family: TFamily,
  Component: ComponentType<RendererProps<Extract<FilePreviewModel, { family: TFamily }>>>,
): FilePreviewRendererComponent {
  return function AdaptedFilePreviewRenderer(props) {
    if (props.model.family !== family) return <UnknownRendererContract model={props.model} />;
    const model = props.model as Extract<FilePreviewModel, { family: TFamily }>;
    return <Component {...props} model={model} />;
  };
}

function processorAction(request: RequestSourceDerivationRequest) {
  const label = request.processor
    .split("-")
    .map((part) => part[0]?.toUpperCase() + part.slice(1))
    .join(" ");
  const maximumDimension = request.configuration?.maximumDimension;
  return typeof maximumDimension === "number" ? `${label} ${maximumDimension}px` : label;
}

function tableData(text: string, delimiter?: "," | "\t") {
  try {
    const value = JSON.parse(text) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      if (Array.isArray(record.columns) && Array.isArray(record.rows)) {
        return {
          columns: record.columns.slice(0, 50).map((column) => String(column)),
          rows: record.rows.slice(0, 100),
        };
      }
    }
  } catch {
    // Fall through to the bounded delimited-text model.
  }
  if (!delimiter) return undefined;
  const rows = text
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(0, 101)
    .map((row) => parseDelimitedRow(row, delimiter).slice(0, 50));
  const columns = rows.shift();
  return columns ? { columns, rows } : undefined;
}

function parseDelimitedRow(value: string, delimiter: "," | "\t") {
  const cells: string[] = [];
  let current = "";
  let quoted = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (character === '"' && quoted && value[index + 1] === '"') {
      current += '"';
      index += 1;
    } else if (character === '"') {
      quoted = !quoted;
    } else if (character === delimiter && !quoted) {
      cells.push(current);
      current = "";
    } else {
      current += character;
    }
  }
  cells.push(current);
  return cells;
}

function cellValue(row: unknown, column: string, columnIndex: number) {
  if (Array.isArray(row)) return row[columnIndex];
  if (row && typeof row === "object") return (row as Record<string, unknown>)[column];
  return columnIndex === 0 ? row : "";
}

function displayCell(value: unknown) {
  if (value === null) return "null";
  if (value === undefined) return "";
  if (typeof value === "string") return value.slice(0, 2_000);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value).slice(0, 2_000);
  } catch {
    return "[unavailable]";
  }
}

function formatBytes(value: number) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
}

function domSafeId(value: string) {
  return value.replace(/[^a-z0-9_-]+/gi, "-").slice(0, 100) || "file-preview";
}

const imageStyle = {
  display: "block",
  maxWidth: "100%",
  maxHeight: 640,
  objectFit: "contain",
} as const;
const pageListStyle = { display: "grid", gap: 12 } as const;
const figureStyle = { margin: 0 } as const;
const mediaStyle = { width: "100%" } as const;
const videoStyle = { width: "100%", maxHeight: 640 } as const;
const documentFrameStyle = { width: "100%", minHeight: 480, border: 0 } as const;
