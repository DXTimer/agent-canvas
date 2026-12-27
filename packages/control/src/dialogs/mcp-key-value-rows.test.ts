import { expect, test } from "bun:test";
import { parseKeyValueLines, serializeKeyValueRows } from "./mcp-key-value-rows";

test("a secret row becomes a placeholder named after its key, never typed by hand", () => {
  const text = serializeKeyValueRows("env", [
    { key: "GITHUB_TOKEN", value: "", secret: true },
    { key: "LOG_LEVEL", value: "debug", secret: false },
  ]);
  expect(text).toBe("GITHUB_TOKEN={{agent-canvas-secret:env%3AGITHUB_TOKEN}}\nLOG_LEVEL=debug");
  expect(parseKeyValueLines(text)).toEqual([
    { key: "GITHUB_TOKEN", value: "{{agent-canvas-secret:env%3AGITHUB_TOKEN}}", secret: true },
    { key: "LOG_LEVEL", value: "debug", secret: false },
  ]);
});

test("a bearer token is a selectable secret and its prefix is preserved", () => {
  const rows = parseKeyValueLines("Authorization=Bearer {{agent-canvas-secret:token}}");
  expect(rows[0]).toMatchObject({ key: "Authorization", secret: true });
  expect(serializeKeyValueRows("header", rows)).toBe(
    "Authorization=Bearer {{agent-canvas-secret:token}}",
  );
});

test("editing another row or renaming a field preserves custom slots and their bindings", () => {
  const rows = parseKeyValueLines("Authorization=Bearer {{agent-canvas-secret:shared%3Alinear}} ");
  rows[0]!.key = "X-Authorization";
  expect(serializeKeyValueRows("header", rows)).toBe(
    "X-Authorization=Bearer {{agent-canvas-secret:shared%3Alinear}} ",
  );
});

test("malformed or multiple placeholders round-trip as advanced text", () => {
  const text =
    "TOKEN={{agent-canvas-secret:%}}\nAUTH={{agent-canvas-secret:first}}:{{agent-canvas-secret:second}}";
  const rows = parseKeyValueLines(text);
  expect(rows.every((row) => !row.secret)).toBe(true);
  expect(serializeKeyValueRows("env", rows)).toBe(text);
});
