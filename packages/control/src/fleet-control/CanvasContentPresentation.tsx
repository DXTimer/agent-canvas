import { useEffect, useMemo, useRef, useState } from "react";
import { Markdown } from "@astryxdesign/core/Markdown";
import { Text } from "@astryxdesign/core/Text";
import {
  requiredImagePreviewDimension,
  selectAdaptiveImagePreview,
  type CanvasImagePreviewVariant,
} from "./adaptive-image-preview";
import type { CanvasContentFamily } from "./types";
import { CanvasVisualImage } from "./CanvasVisualImage";

type CanvasContentPresentationProps = {
  active: boolean;
  family: CanvasContentFamily;
  height: number;
  imageAlt: string;
  imagePreviewVariants?: CanvasImagePreviewVariant[];
  previewMediaType: string;
  previewUrl: string;
  primaryMediaType: string;
  primaryUrl: string;
  title: string;
  width: number;
  zoom?: number;
  onNaturalSize?: (width: number, height: number) => void;
  onImageEdit?: () => void;
};

export function CanvasContentPresentation(props: CanvasContentPresentationProps) {
  switch (props.family) {
    case "image": {
      const requiredDimension = requiredImagePreviewDimension({
        width: props.width,
        height: props.height,
        zoom: props.zoom ?? 1,
        devicePixelRatio: globalThis.devicePixelRatio ?? 1,
      });
      return (
        <CanvasVisualImage
          active={props.active}
          alt={props.imageAlt}
          height={props.height}
          onNaturalSize={props.onNaturalSize}
          onEdit={props.onImageEdit}
          src={selectAdaptiveImagePreview({
            variants: props.imagePreviewVariants ?? [],
            originalUrl: props.primaryUrl,
            originalMediaType: props.primaryMediaType,
            fallbackUrl: props.previewUrl,
            requiredDimension,
          })}
          title={props.title}
          width={props.width}
        />
      );
    }
    case "pdf":
    case "office":
      return <DocumentCanvasPresentation {...props} />;
    case "video":
      return <VideoCanvasPresentation {...props} />;
    case "audio":
      return <AudioCanvasPresentation {...props} />;
    case "text":
      return <TextCanvasPresentation {...props} />;
    case "json":
    case "csv":
      return <StructuredCanvasPresentation {...props} />;
    case "directory":
    case "archive":
      return <CollectionCanvasPresentation {...props} />;
    case "unknown":
      return <CanvasContentFallback {...props} />;
  }
}

function DocumentCanvasPresentation(props: CanvasContentPresentationProps) {
  const label = props.family === "pdf" ? "PDF" : officeLabel(props.title);
  return (
    <ContentSurface active={props.active} title={props.title} tone="paper">
      {props.previewUrl && props.previewMediaType.startsWith("image/") ? (
        <img
          alt={`First rendered page of ${props.title}`}
          draggable={false}
          src={props.previewUrl}
          style={containedMediaStyle}
        />
      ) : (
        <DocumentFallback label={label} title={props.title} />
      )}
      <CornerBadge active={props.active} label={label} />
    </ContentSurface>
  );
}

function VideoCanvasPresentation(props: CanvasContentPresentationProps) {
  return (
    <ContentSurface active={props.active} title={props.title}>
      {props.previewUrl ? (
        <img
          alt={`Poster frame of ${props.title}`}
          draggable={false}
          src={props.previewUrl}
          style={coverMediaStyle}
        />
      ) : props.primaryUrl ? (
        <video
          aria-label={`Video preview of ${props.title}`}
          muted
          playsInline
          preload="metadata"
          src={props.primaryUrl}
          style={coverMediaStyle}
        />
      ) : (
        <DocumentFallback label="VIDEO" title={props.title} />
      )}
      <span
        aria-hidden="true"
        style={{
          position: "absolute",
          left: "50%",
          top: "50%",
          width: 46,
          height: 46,
          display: "grid",
          placeItems: "center",
          border: "1px solid rgba(255,255,255,.38)",
          borderRadius: "50%",
          background: "rgba(5,5,8,.64)",
          boxShadow: "0 5px 18px rgba(0,0,0,.35)",
          color: "#fff",
          fontSize: 18,
          opacity: props.active ? 1 : 0.82,
          transform: "translate(-50%, -50%)",
        }}
      >
        ▶
      </span>
      <CornerBadge active={props.active} label="VIDEO" />
    </ContentSurface>
  );
}

type WaveformData = {
  duration: number;
  peaks: number[];
};

function AudioCanvasPresentation(props: CanvasContentPresentationProps) {
  const waveform = useJsonResource<WaveformData>(props.previewUrl);
  const containerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const container = containerRef.current;
    if (
      !container ||
      waveform.phase !== "ready" ||
      !validWaveform(waveform.value) ||
      !props.primaryUrl
    ) {
      return;
    }
    let cancelled = false;
    let destroy: () => void = () => undefined;
    void import("wavesurfer.js").then(({ default: WaveSurfer }) => {
      if (cancelled) return;
      const instance = WaveSurfer.create({
        container,
        url: props.primaryUrl,
        peaks: [waveform.value.peaks],
        duration: waveform.value.duration,
        height: Math.max(58, props.height - 54),
        normalize: true,
        waveColor: "#596678",
        progressColor: "#7fb8ff",
        cursorColor: "#dcecff",
        cursorWidth: props.active ? 1 : 0,
        interact: props.active,
        dragToSeek: props.active,
        barWidth: 2,
        barGap: 2,
        barRadius: 2,
      });
      destroy = () => instance.destroy();
    });
    return () => {
      cancelled = true;
      destroy();
    };
  }, [props.active, props.height, props.primaryUrl, waveform]);

  return (
    <ContentSurface active={props.active} title={props.title}>
      <div
        style={{
          position: "absolute",
          inset: "10px 14px 34px",
          display: "flex",
          alignItems: "center",
        }}
      >
        {waveform.phase === "ready" && validWaveform(waveform.value) ? (
          <div
            aria-label={`Waveform of ${props.title}`}
            ref={containerRef}
            style={{ width: "100%", pointerEvents: props.active ? "all" : "none" }}
          />
        ) : (
          <FallbackWaveform seed={props.title} />
        )}
      </div>
      <CornerBadge active={props.active} label="AUDIO" />
    </ContentSurface>
  );
}

function TextCanvasPresentation(props: CanvasContentPresentationProps) {
  const resource = useTextResource(props.previewUrl || props.primaryUrl);
  const language = codeLanguage(props.title);
  return (
    <ContentSurface active={props.active} title={props.title} tone="paper">
      {resource.phase === "ready" ? (
        isMarkdown(props.title, props.primaryMediaType) ? (
          <article className="canvas-content-markdown-astryx">
            <Markdown
              components={{
                link: ({ children }) => (
                  <Text as="span" color="accent">
                    {children}
                  </Text>
                ),
                image: () => null,
              }}
              density="compact"
              headingLevelStart={3}
            >
              {resource.value}
            </Markdown>
          </article>
        ) : language ? (
          <CanvasCodePreview code={resource.value} language={language} />
        ) : (
          <pre style={plainTextStyle}>{resource.value}</pre>
        )
      ) : (
        <TextSkeleton failed={resource.phase === "error"} />
      )}
      <CornerBadge active={props.active} label={language?.toUpperCase() || "TEXT"} />
    </ContentSurface>
  );
}

type ShikiToken = { content: string; color?: string };
const highlightedCodeCache = new Map<string, Promise<ShikiToken[][]>>();

function CanvasCodePreview({ code, language }: { code: string; language: string }) {
  const [tokens, setTokens] = useState<ShikiToken[][] | null>(null);
  useEffect(() => {
    let cancelled = false;
    void highlightCode(code.slice(0, 24_000), language).then((value) => {
      if (!cancelled) setTokens(value);
    });
    return () => {
      cancelled = true;
    };
  }, [code, language]);
  if (!tokens) return <pre style={plainTextStyle}>{code}</pre>;
  return (
    <pre aria-label={`${language} source preview`} style={plainTextStyle}>
      {tokens.slice(0, 18).map((line, lineIndex) => (
        <div key={lineIndex}>
          {line.map((token, tokenIndex) => (
            <span key={tokenIndex} style={{ color: token.color || "light-dark(#344054, #d0d5dd)" }}>
              {token.content}
            </span>
          ))}
        </div>
      ))}
    </pre>
  );
}

async function highlightCode(code: string, language: string): Promise<ShikiToken[][]> {
  const key = `${language}\0${code}`;
  const cached = highlightedCodeCache.get(key);
  if (cached) return cached;
  const highlighted = highlightCodeUncached(code, language);
  highlightedCodeCache.set(key, highlighted);
  if (highlightedCodeCache.size > 24) {
    const oldest = highlightedCodeCache.keys().next().value;
    if (oldest) highlightedCodeCache.delete(oldest);
  }
  return highlighted;
}

async function highlightCodeUncached(code: string, language: string): Promise<ShikiToken[][]> {
  try {
    const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, theme, languageModule] =
      await Promise.all([
        import("shiki/core"),
        import("shiki/engine/javascript"),
        import("@shikijs/themes/vitesse-light"),
        shikiLanguage(language),
      ]);
    const highlighter = await createHighlighterCore({
      themes: [theme.default],
      langs: [languageModule.default],
      engine: createJavaScriptRegexEngine(),
    });
    try {
      return highlighter.codeToTokensBase(code, {
        lang: language,
        theme: "vitesse-light",
      });
    } finally {
      highlighter.dispose();
    }
  } catch {
    return code.split(/\r?\n/).map((line) => [{ content: line }]);
  }
}

function shikiLanguage(language: string): Promise<{ default: never }> {
  switch (language) {
    case "typescript":
      return import("@shikijs/langs/typescript") as Promise<{ default: never }>;
    case "tsx":
      return import("@shikijs/langs/tsx") as Promise<{ default: never }>;
    case "javascript":
      return import("@shikijs/langs/javascript") as Promise<{ default: never }>;
    case "jsx":
      return import("@shikijs/langs/jsx") as Promise<{ default: never }>;
    case "css":
      return import("@shikijs/langs/css") as Promise<{ default: never }>;
    case "python":
      return import("@shikijs/langs/python") as Promise<{ default: never }>;
    case "rust":
      return import("@shikijs/langs/rust") as Promise<{ default: never }>;
    case "go":
      return import("@shikijs/langs/go") as Promise<{ default: never }>;
    case "java":
      return import("@shikijs/langs/java") as Promise<{ default: never }>;
    case "sql":
      return import("@shikijs/langs/sql") as Promise<{ default: never }>;
    case "shell":
      return import("@shikijs/langs/shellscript") as Promise<{ default: never }>;
    case "yaml":
      return import("@shikijs/langs/yaml") as Promise<{ default: never }>;
    default:
      return import("@shikijs/langs/javascript") as Promise<{ default: never }>;
  }
}

function StructuredCanvasPresentation(props: CanvasContentPresentationProps) {
  const resource = useJsonResource<Record<string, unknown>>(props.previewUrl || props.primaryUrl);
  const table = resource.phase === "ready" ? structuredRows(resource.value) : undefined;
  return (
    <ContentSurface active={props.active} title={props.title} tone="paper">
      {table ? (
        <div style={tableViewportStyle}>
          <table style={tableStyle}>
            <thead>
              <tr>
                {table.columns.slice(0, 6).map((column) => (
                  <th key={column} style={tableHeaderStyle}>
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.slice(0, 7).map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {table.columns.slice(0, 6).map((column) => (
                    <td key={column} style={tableCellStyle}>
                      {displayCell(row[column])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <TextSkeleton failed={resource.phase === "error"} />
      )}
      <CornerBadge active={props.active} label={props.family.toUpperCase()} />
    </ContentSurface>
  );
}

function CollectionCanvasPresentation(props: CanvasContentPresentationProps) {
  const visualPreview = props.previewMediaType.startsWith("image/") ? props.previewUrl : "";
  const manifestUrl = visualPreview ? props.primaryUrl : props.previewUrl;
  const resource = useJsonResource<Record<string, unknown>>(manifestUrl);
  const entries =
    resource.phase === "ready" && Array.isArray(resource.value.entries)
      ? resource.value.entries.slice(0, 8)
      : [];
  return (
    <ContentSurface active={props.active} title={props.title} tone="paper">
      {visualPreview ? (
        <img
          alt={`Contact sheet for ${props.title}`}
          draggable={false}
          src={visualPreview}
          style={containedMediaStyle}
        />
      ) : (
        <div style={{ padding: "13px 15px 38px" }}>
          <div
            style={{
              marginBottom: 9,
              color: "light-dark(#667085, #b9c0cc)",
              fontSize: 10,
            }}
          >
            {resource.phase === "ready" && typeof resource.value.entryCount === "number"
              ? `${resource.value.entryCount} entries`
              : props.family === "archive"
                ? "Inventory unavailable"
                : "Folder contents"}
          </div>
          {entries.map((entry, index) => {
            const record =
              entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
            const path =
              typeof record.path === "string"
                ? record.path
                : typeof record.fileName === "string"
                  ? record.fileName
                  : `Entry ${index + 1}`;
            return (
              <div
                key={`${path}:${index}`}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  minHeight: 24,
                  borderBottom: "1px solid light-dark(rgba(15,23,42,.08), rgba(255,255,255,.09))",
                  color: "light-dark(#344054, #d0d5dd)",
                  fontSize: 11,
                }}
              >
                <span style={{ color: "light-dark(#667085, #98a2b3)" }}>
                  {path.endsWith("/") ? "▾" : "·"}
                </span>
                <span
                  style={{
                    minWidth: 0,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {path}
                </span>
              </div>
            );
          })}
        </div>
      )}
      <CornerBadge
        active={props.active}
        label={props.family === "directory" ? "FOLDER" : "ARCHIVE"}
      />
    </ContentSurface>
  );
}

function CanvasContentFallback(props: CanvasContentPresentationProps) {
  return (
    <ContentSurface active={props.active} title={props.title} tone="paper">
      <DocumentFallback label="FILE" title={props.title} />
    </ContentSurface>
  );
}

function ContentSurface({
  active,
  children,
  title,
  tone = "media",
}: {
  active: boolean;
  children: React.ReactNode;
  title: string;
  tone?: "media" | "paper";
}) {
  return (
    <div
      data-canvas-content-presentation
      style={{
        position: "absolute",
        inset: 0,
        overflow: "hidden",
        border: `1px solid ${
          active ? "rgba(53,109,243,.72)" : "light-dark(rgba(15,23,42,.12), rgba(255,255,255,.14))"
        }`,
        borderRadius: 10,
        background: tone === "paper" ? "light-dark(#ffffff, #1d2027)" : "#111318",
        boxShadow: active
          ? "0 14px 42px rgba(15,23,42,.18), 0 0 0 1px rgba(53,109,243,.14)"
          : "0 12px 34px rgba(15,23,42,.14)",
      }}
    >
      {children}
      <div
        aria-hidden={!active}
        style={{
          position: "absolute",
          right: 0,
          bottom: 0,
          left: 0,
          overflow: "hidden",
          padding: "17px 12px 9px",
          background:
            tone === "paper"
              ? "linear-gradient(180deg, transparent, light-dark(rgba(255,255,255,.96), rgba(29,32,39,.96)))"
              : "linear-gradient(180deg, transparent, rgba(4,4,6,.9))",
          color: tone === "paper" ? "light-dark(#182230, #f1f2f5)" : "#f1f2f5",
          fontSize: 12,
          fontWeight: 620,
          opacity: active ? 1 : 0,
          textOverflow: "ellipsis",
          textShadow: tone === "paper" ? "none" : "0 1px 3px rgba(0,0,0,.8)",
          transition: "opacity 120ms ease",
          whiteSpace: "nowrap",
        }}
      >
        {title}
      </div>
    </div>
  );
}

function CornerBadge({ active, label }: { active: boolean; label: string }) {
  return (
    <span
      style={{
        position: "absolute",
        top: 9,
        right: 9,
        padding: "3px 6px",
        border: "1px solid rgba(255,255,255,.14)",
        borderRadius: 5,
        background: "rgba(6,7,10,.66)",
        color: "#c5cad3",
        font: "8.5px 'JetBrains Mono', ui-monospace, monospace",
        letterSpacing: ".45px",
        opacity: active ? 1 : 0.7,
      }}
    >
      {label}
    </span>
  );
}

function DocumentFallback({ label, title }: { label: string; title: string }) {
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        display: "grid",
        placeItems: "center",
        padding: 24,
        background:
          "linear-gradient(145deg, rgba(53,109,243,.08), transparent 45%), light-dark(#f8fafc, #1d2027)",
        color: "light-dark(#667085, #b9c0cc)",
        textAlign: "center",
      }}
    >
      <div>
        <div style={{ color: "light-dark(#344054, #e4e7ec)", fontSize: 30, fontWeight: 760 }}>
          {label}
        </div>
        <div
          style={{
            maxWidth: 240,
            marginTop: 9,
            overflow: "hidden",
            fontSize: 11,
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {title}
        </div>
      </div>
    </div>
  );
}

function TextSkeleton({ failed }: { failed: boolean }) {
  return (
    <div
      style={{
        padding: 16,
        color: failed ? "#b42318" : "light-dark(#667085, #b9c0cc)",
        fontSize: 11,
      }}
    >
      {failed ? "Preview unavailable" : "Preparing preview…"}
    </div>
  );
}

function FallbackWaveform({ seed }: { seed: string }) {
  const bars = useMemo(
    () =>
      Array.from({ length: 54 }, (_, index) => {
        const code = seed.charCodeAt(index % Math.max(1, seed.length)) || 17;
        return 18 + ((code * (index + 7)) % 62);
      }),
    [seed],
  );
  return (
    <div
      aria-hidden="true"
      style={{ width: "100%", height: "74%", display: "flex", alignItems: "center", gap: 2 }}
    >
      {bars.map((height, index) => (
        <span
          key={index}
          style={{
            minWidth: 1,
            height: `${height}%`,
            flex: 1,
            borderRadius: 2,
            background: index < 16 ? "#6f9fd5" : "#465263",
          }}
        />
      ))}
    </div>
  );
}

function useTextResource(url: string) {
  const [state, setState] = useState<
    { phase: "loading" } | { phase: "ready"; value: string } | { phase: "error"; message: string }
  >({ phase: "loading" });
  useEffect(() => {
    if (!url) {
      setState({ phase: "error", message: "Preview unavailable" });
      return;
    }
    const controller = new AbortController();
    setState({ phase: "loading" });
    void fetch(url, { cache: "force-cache", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Preview request failed (${response.status}).`);
        return (await response.text()).slice(0, 64_000);
      })
      .then((value) => setState({ phase: "ready", value }))
      .catch((error) => {
        if (!controller.signal.aborted) {
          setState({
            phase: "error",
            message: error instanceof Error ? error.message : "Preview request failed.",
          });
        }
      });
    return () => controller.abort();
  }, [url]);
  return state;
}

function useJsonResource<T>(url: string) {
  const [state, setState] = useState<
    { phase: "loading" } | { phase: "ready"; value: T } | { phase: "error"; message: string }
  >({ phase: "loading" });
  useEffect(() => {
    if (!url) {
      setState({ phase: "error", message: "Preview unavailable" });
      return;
    }
    const controller = new AbortController();
    setState({ phase: "loading" });
    void fetch(url, { cache: "force-cache", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Preview request failed (${response.status}).`);
        return (await response.json()) as T;
      })
      .then((value) => setState({ phase: "ready", value }))
      .catch((error) => {
        if (!controller.signal.aborted) {
          setState({
            phase: "error",
            message: error instanceof Error ? error.message : "Preview request failed.",
          });
        }
      });
    return () => controller.abort();
  }, [url]);
  return state;
}

function validWaveform(value: WaveformData) {
  return (
    Number.isFinite(value.duration) &&
    value.duration > 0 &&
    Array.isArray(value.peaks) &&
    value.peaks.length > 1 &&
    value.peaks.every((peak) => typeof peak === "number" && Number.isFinite(peak))
  );
}

function structuredRows(value: Record<string, unknown>) {
  const columns = Array.isArray(value.columns)
    ? value.columns.filter((column): column is string => typeof column === "string")
    : [];
  const rows: Array<Record<string, unknown>> = Array.isArray(value.rows)
    ? value.rows.map(
        (row): Record<string, unknown> =>
          row && typeof row === "object" && !Array.isArray(row)
            ? (row as Record<string, unknown>)
            : { value: row },
      )
    : [];
  return columns.length && rows.length ? { columns, rows } : undefined;
}

function displayCell(value: unknown) {
  if (value === null) return "null";
  if (value === undefined) return "";
  if (typeof value === "object") return JSON.stringify(value).slice(0, 80);
  return String(value).slice(0, 80);
}

function officeLabel(title: string) {
  if (/\.(?:pptx?|odp)$/i.test(title)) return "SLIDES";
  if (/\.(?:xlsx?|ods)$/i.test(title)) return "SHEET";
  return "DOC";
}

function isMarkdown(title: string, mediaType: string) {
  return mediaType === "text/markdown" || /\.mdx?$/i.test(title);
}

function codeLanguage(title: string) {
  const extension = title.toLowerCase().split(".").pop();
  return (
    {
      ts: "typescript",
      tsx: "tsx",
      js: "javascript",
      jsx: "jsx",
      css: "css",
      py: "python",
      rs: "rust",
      go: "go",
      java: "java",
      sql: "sql",
      sh: "shell",
      bash: "shell",
      yaml: "yaml",
      yml: "yaml",
    }[extension || ""] || undefined
  );
}

const containedMediaStyle: React.CSSProperties = {
  width: "100%",
  height: "100%",
  display: "block",
  objectFit: "contain",
  background: "light-dark(#ffffff, #17191f)",
};

const coverMediaStyle: React.CSSProperties = {
  width: "100%",
  height: "100%",
  display: "block",
  objectFit: "cover",
  background: "#09090b",
};

const plainTextStyle: React.CSSProperties = {
  position: "absolute",
  inset: "0 0 30px",
  overflow: "hidden",
  margin: 0,
  padding: "13px 15px",
  color: "light-dark(#344054, #d0d5dd)",
  font: "10.5px/1.5 'JetBrains Mono', ui-monospace, monospace",
  whiteSpace: "pre-wrap",
};

const tableViewportStyle: React.CSSProperties = {
  position: "absolute",
  inset: "0 0 30px",
  overflow: "hidden",
  padding: 10,
};

const tableStyle: React.CSSProperties = {
  width: "100%",
  borderCollapse: "collapse",
  tableLayout: "fixed",
  color: "light-dark(#344054, #d0d5dd)",
  font: "9.5px/1.3 'JetBrains Mono', ui-monospace, monospace",
};

const tableHeaderStyle: React.CSSProperties = {
  overflow: "hidden",
  padding: "6px 7px",
  border: "1px solid light-dark(#d0d5dd, #475467)",
  background: "light-dark(#f2f4f7, #24272e)",
  color: "light-dark(#175cd3, #84adff)",
  textAlign: "left",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const tableCellStyle: React.CSSProperties = {
  overflow: "hidden",
  padding: "5px 7px",
  border: "1px solid light-dark(#e4e7ec, #344054)",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};
