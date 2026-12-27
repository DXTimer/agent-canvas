import type { DerivativeProcessor } from "../types";
import {
  MAXIMUM_TABLE_COLUMNS,
  MAXIMUM_TABLE_ROWS,
  jsonOutput,
  normalizedMediaType,
  primaryResource,
  readBounded,
  safeStem,
  textOutput,
} from "./common";

const TEXT_MEDIA_TYPES = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "application/x-ndjson",
  "application/xml",
  "text/xml",
]);

export const boundedTextPreviewProcessor: DerivativeProcessor = {
  id: "bounded-text-preview",
  version: "1",
  isolation: "in_process_safe",
  async process(input) {
    const { resource, path } = primaryResource(input);
    const mediaType = normalizedMediaType(resource);
    if (!TEXT_MEDIA_TYPES.has(mediaType) && !mediaType.startsWith("text/"))
      throw new Error(`Text preview does not support ${mediaType}.`);
    const { bytes, truncated } = await readBounded(path);
    const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    const suffix = truncated ? `\n\n[Preview truncated after ${bytes.byteLength} bytes.]\n` : "";
    return [
      textOutput(
        "extracted_text",
        `${safeStem(resource.fileName)}.preview.txt`,
        `${decoded}${suffix}`,
      ),
    ];
  },
};

export const structuredTableSampleProcessor: DerivativeProcessor = {
  id: "structured-table-sample",
  version: "1",
  isolation: "in_process_safe",
  async process(input) {
    const { resource, path } = primaryResource(input);
    const mediaType = normalizedMediaType(resource);
    if (
      mediaType !== "application/json" &&
      mediaType !== "text/csv" &&
      mediaType !== "application/x-ndjson"
    ) {
      throw new Error(`Structured table sampling does not support ${mediaType}.`);
    }
    const { bytes, truncated } = await readBounded(path);
    const value = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    const sample =
      mediaType === "text/csv"
        ? csvSample(value)
        : jsonSample(value, mediaType === "application/x-ndjson");
    return [
      jsonOutput("preview", `${safeStem(resource.fileName)}.sample.json`, {
        ...sample,
        truncated,
        inspectedBytes: bytes.byteLength,
      }),
    ];
  },
};

function csvSample(value: string) {
  const rows = value
    .split(/\r?\n/)
    .filter((row) => row.length > 0)
    .slice(0, MAXIMUM_TABLE_ROWS + 1);
  const parsed = rows.map((row) => parseCsvRow(row).slice(0, MAXIMUM_TABLE_COLUMNS));
  const header = parsed.shift() ?? [];
  return {
    format: "csv",
    columns: header,
    rows: parsed,
    rowCountSampled: parsed.length,
    limits: { maximumRows: MAXIMUM_TABLE_ROWS, maximumColumns: MAXIMUM_TABLE_COLUMNS },
  };
}
function parseCsvRow(row: string) {
  const cells: string[] = [];
  let current = "";
  let quoted = false;
  for (let index = 0; index < row.length; index += 1) {
    const char = row[index]!;
    if (char === '"' && quoted && row[index + 1] === '"') {
      current += '"';
      index += 1;
    } else if (char === '"') quoted = !quoted;
    else if (char === "," && !quoted) {
      cells.push(current);
      current = "";
    } else current += char;
  }
  cells.push(current);
  return cells;
}
function jsonSample(value: string, ndjson: boolean) {
  const parsed: unknown = ndjson
    ? value
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(0, MAXIMUM_TABLE_ROWS)
        .map((line) => JSON.parse(line))
    : JSON.parse(value);
  const rows = Array.isArray(parsed) ? parsed.slice(0, MAXIMUM_TABLE_ROWS) : [parsed];
  const columns = [
    ...new Set(
      rows.flatMap((row) =>
        row && typeof row === "object" && !Array.isArray(row)
          ? Object.keys(row as Record<string, unknown>)
          : ["value"],
      ),
    ),
  ].slice(0, MAXIMUM_TABLE_COLUMNS);
  return {
    format: ndjson ? "ndjson" : "json",
    columns,
    rows: rows.map((row) => summarizeValue(row, 0)),
    rowCountSampled: rows.length,
    limits: { maximumRows: MAXIMUM_TABLE_ROWS, maximumColumns: MAXIMUM_TABLE_COLUMNS },
  };
}
function summarizeValue(value: unknown, depth: number): unknown {
  if (depth >= 3) return "[depth limited]";
  if (Array.isArray(value))
    return value.slice(0, 16).map((entry) => summarizeValue(entry, depth + 1));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .slice(0, MAXIMUM_TABLE_COLUMNS)
        .map(([key, entry]) => [key, summarizeValue(entry, depth + 1)]),
    );
  if (typeof value === "string") return value.slice(0, 2_000);
  return value;
}
