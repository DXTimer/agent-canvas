import React from "react";
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ProviderDiagnostics } from "./ProviderDiagnostics";
test("normal pending provider work does not display diagnostics", () => {
  expect(
    renderToStaticMarkup(
      <ProviderDiagnostics
        value={{
          decodeFailures: 0,
          unknownEvents: 0,
          pendingCount: 2,
          oldestPendingAgeMs: 1000,
          pending: [{ method: "turn/start", ageMs: 1000 }],
          uncertain: [],
        }}
      />,
    ),
  ).toBe("");
});
test("anomalies expose bounded metadata without rendering unknown raw fields", () => {
  const html = renderToStaticMarkup(
    <ProviderDiagnostics
      value={{
        decodeFailures: 1,
        unknownEvents: 2,
        pendingCount: 0,
        oldestPendingAgeMs: 0,
        uncertain: [{ method: "turn/start", ageMs: 1000 }],
        lastFailure: { at: "now", kind: "decode", name: "ParseError", raw: "SECRET RAW PAYLOAD" },
        raw: "SECRET RAW PAYLOAD",
      }}
    />,
  );
  expect(html).toContain("Provider diagnostics (4)");
  expect(html).not.toContain("SECRET RAW PAYLOAD");
  expect(html).toContain('aria-expanded="false"');
});
