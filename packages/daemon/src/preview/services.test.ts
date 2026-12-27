import { describe, expect, test } from "bun:test";
import { parseOvermindStatus, parseProcfileNames } from "./services";

describe("overmind status parsing", () => {
  test("reads the process table", () => {
    // Verbatim shape from `overmind status` against a live socket.
    const statuses = parseOvermindStatus(
      [
        "PROCESS   PID       STATUS",
        "api       85983     running",
        "web       85986     running",
      ].join("\n"),
    );
    expect(statuses.get("api")).toBe("running");
    expect(statuses.get("web")).toBe("running");
    expect(statuses.size).toBe(2);
  });

  test("a supervisor whose processes all exited reports them dead, not absent", () => {
    // Observed live: the supervisor survives with every process at pid 0.
    const statuses = parseOvermindStatus(
      [
        "PROCESS           PID       STATUS",
        "worker-priority   0         dead",
        "worker-background 0         dead",
      ].join("\n"),
    );
    expect(statuses.get("worker-priority")).toBe("dead");
    expect(statuses.get("worker-background")).toBe("dead");
  });

  test("hyphenated names wider than the column still parse", () => {
    const statuses = parseOvermindStatus("PROCESS PID STATUS\nworker-background 0 dead");
    expect([...statuses.keys()]).toEqual(["worker-background"]);
  });

  test("the header is never mistaken for a process", () => {
    expect(parseOvermindStatus("PROCESS   PID       STATUS").size).toBe(0);
  });

  test("blank and short lines are skipped", () => {
    expect(parseOvermindStatus("\n\napi\n").size).toBe(0);
  });
});

describe("Procfile parsing", () => {
  test("reads names and ignores comments and blanks", () => {
    const contents = [
      "# Procfile.preview — full wired stack",
      "",
      "api:               cd apps/backend && poetry run uvicorn api.main:app --port ${API_PORT}",
      "worker-priority:   cd apps/backend && poetry run taskiq worker broker_high_priority",
      "# scheduler:       disabled for now",
    ].join("\n");
    expect(parseProcfileNames(contents)).toEqual(["api", "worker-priority"]);
  });

  test("a commented-out process is not counted as expected", () => {
    // Otherwise the roster inflates `total` and the env never reads as fully up.
    expect(parseProcfileNames("# api: something")).toEqual([]);
  });

  test("returns an empty roster for an empty file rather than throwing", () => {
    expect(parseProcfileNames("")).toEqual([]);
  });
});
