/**
 * The MCP editor stores environment variables and headers as `KEY=value`
 * lines. The editor shows them as rows, each either plain text or a secret.
 * A secret row contains one placeholder, so nobody types
 * `{{agent-canvas-secret:…}}` by hand.
 */
export type McpKeyValueRow = { key: string; value: string; secret: boolean };

export function secretValueParts(value: string) {
  const matches = [...value.matchAll(/\{\{agent-canvas-secret:([^{}]+)\}\}/g)];
  if (matches.length !== 1) return undefined;
  const match = matches[0]!;
  try {
    return {
      slot: decodeURIComponent(match[1]!),
      placeholder: match[0],
      prefix: value.slice(0, match.index),
      suffix: value.slice(match.index! + match[0].length),
    };
  } catch {
    return undefined;
  }
}

export function secretPlaceholder(kind: "env" | "header", key: string) {
  return `{{agent-canvas-secret:${encodeURIComponent(`${kind}:${key}`)}}}`;
}

export function parseKeyValueLines(text: string): McpKeyValueRow[] {
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => {
      const eq = line.indexOf("=");
      const key = (eq >= 0 ? line.slice(0, eq) : line).trim();
      const value = eq >= 0 ? line.slice(eq + 1) : "";
      return { key, value, secret: Boolean(secretValueParts(value)) };
    });
}

export function serializeKeyValueRows(kind: "env" | "header", rows: McpKeyValueRow[]) {
  return rows
    .filter((row) => row.key.trim() || row.value.trim())
    .map((row) => {
      const key = row.key.trim();
      return `${key}=${row.secret && !secretValueParts(row.value) ? secretPlaceholder(kind, key) : row.value}`;
    })
    .join("\n");
}
