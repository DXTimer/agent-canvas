import { expect, test } from "bun:test";
import { fileImportFromRow, fileImportPartFromRow } from "./records";

test("maps validated file import records", () => {
  const record = fileImportFromRow({
    id: "import-1",
    idempotency_key_digest: "digest",
    actor_kind: "user",
    actor_id: "user-1",
    correlation_id: "correlation-1",
    connection_id: "connection-1",
    acquisition_channel: "drop",
    mode: "managed_copy",
    state: "receiving",
    trust_level: "user",
    sensitivity: "internal",
    destination_canvas_id: "canvas-1",
    destination_x: 10.5,
    destination_y: 20.5,
    batch_layout: "grid",
    target_source_item_id: null,
    part_count: 1,
    total_bytes: 12,
    received_bytes: 5,
    verified_bytes: 0,
    reserved_bytes: 12,
    progress_json: '{"phase":"upload"}',
    staging_directory_id: "stage-1",
    source_ready: 0,
    result_json: null,
    failure_code: null,
    failure_detail: null,
    started_at: "2026-07-29T00:00:00.000Z",
    finished_at: null,
    created_at: "2026-07-29T00:00:00.000Z",
    updated_at: "2026-07-29T00:00:00.000Z",
  });

  expect(record.state).toBe("receiving");
  expect(record.progress).toEqual({ phase: "upload" });
  expect(record.sourceReady).toBe(false);
});

test("rejects invalid import enums and byte ranges at the row boundary", () => {
  expect(() =>
    fileImportFromRow({
      id: "import-1",
      idempotency_key_digest: "digest",
      actor_kind: "user",
      actor_id: "user-1",
      correlation_id: "correlation-1",
      connection_id: "connection-1",
      acquisition_channel: "telepathy",
      mode: "managed_copy",
      state: "created",
      trust_level: "user",
      sensitivity: "internal",
      part_count: 0,
      total_bytes: 0,
      received_bytes: 0,
      verified_bytes: 0,
      reserved_bytes: 0,
      progress_json: "{}",
      source_ready: 0,
      created_at: "2026-07-29T00:00:00.000Z",
      updated_at: "2026-07-29T00:00:00.000Z",
    }),
  ).toThrow("file import acquisition channel");

  expect(() =>
    fileImportPartFromRow({
      id: "part-1",
      file_import_id: "import-1",
      ordinal: 0,
      state: "receiving",
      file_name: "file.txt",
      expected_size_bytes: 12,
      received_bytes: 5,
      verified_bytes: 0,
      received_ranges_json: '[{"start":5,"end":3}]',
      created_at: "2026-07-29T00:00:00.000Z",
      updated_at: "2026-07-29T00:00:00.000Z",
    }),
  ).toThrow("end precedes start");
});
