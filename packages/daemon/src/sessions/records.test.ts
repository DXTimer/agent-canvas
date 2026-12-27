import { expect, test } from "bun:test";
import { sessionFromRow } from "./records";
import type { SessionLibraryOverlay } from "@agent-canvas/shared";

const overlays: SessionLibraryOverlay[] = [
  { items: [] },
  { presetId: "review", items: [{ kind: "skill", assetId: "review" }] },
];
test.each(overlays)(
  "loading a saved session retains its private provider home selection: %j",
  (libraryOverlay) => {
    const record = sessionFromRow({
      id: "saved-worker",
      host_id: "local",
      context_id: "workspace",
      runtime_adapter: "codex-cli",
      status: "stopped",
      title: "Worker",
      prompt: "Read README",
      launch_options_json: JSON.stringify({ libraryOverlay }),
    });
    expect(record.launchOptions?.libraryOverlay).toEqual(libraryOverlay);
  },
);

test("durable launch options retain empty orchestration overlays and pinned Library assets", () => {
  for (const libraryOverlay of [
    { items: [] },
    {
      presetId: "preset",
      items: [{ kind: "skill", assetId: "review", revision: "r1", digest: "sha256:abc" }],
    },
  ]) {
    const launchOptions = { runtimeMode: "approval-required", libraryOverlay };
    expect(
      sessionFromRow({ id: "session", launch_options_json: JSON.stringify(launchOptions) })
        .launchOptions,
    ).toMatchObject(launchOptions);
  }
  expect(
    sessionFromRow({
      id: "session",
      launch_options_json: JSON.stringify({ libraryOverlay: { items: [] } }),
    }).launchOptions,
  ).toEqual({ libraryOverlay: { items: [] } });
  expect(
    sessionFromRow({
      id: "session",
      launch_options_json: JSON.stringify({
        libraryOverlay: { items: [{ kind: "invalid", assetId: "x" }] },
      }),
    }).launchOptions?.libraryOverlayError,
  ).toContain("Library asset is invalid");
});
