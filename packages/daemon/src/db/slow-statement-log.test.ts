import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  installSlowStatementLog,
  type SlowStatementReport,
  type TimedDatabase,
} from "./slow-statement-log";

test("exec retains real SQLite bindings and reports lock failures without changing the error", () => {
  const db = new Database(":memory:");
  const reports: SlowStatementReport[] = [];
  let clock = 0;
  try {
    db.exec("CREATE TABLE values_test (value TEXT)");
    const originalExec = db.exec.bind(db);
    db.exec = (...args: Parameters<typeof db.exec>) => {
      clock += 300;
      return originalExec(...args);
    };
    installSlowStatementLog(db, {
      thresholdMs: 250,
      now: () => clock,
      onSlow: (report) => reports.push(report),
    });
    const inserted = db.exec("INSERT INTO values_test VALUES (?)", ["binding preserved"]);
    expect(inserted.changes).toBe(1);
    expect(db.prepare("SELECT value FROM values_test").get()).toEqual({
      value: "binding preserved",
    });
    expect(reports[0]?.method).toBe("exec");
    expect(reports[0]?.sql).toBe("INSERT INTO values_test VALUES (?)");
    db.exec("BEGIN IMMEDIATE");
    expect(() => db.exec("BEGIN IMMEDIATE")).toThrow(
      "cannot start a transaction within a transaction",
    );
    expect(reports.at(-1)?.method).toBe("exec");
    expect(reports.at(-1)?.durationMs).toBe(300);
    db.exec("ROLLBACK");
  } finally {
    db.close();
  }
});

function harness(durations: number[]) {
  let clock = 0;
  const queue = [...durations];
  const reports: SlowStatementReport[] = [];
  const db: TimedDatabase = {
    prepare: (_sql: string) => ({
      all: () => {
        clock += queue.shift() ?? 0;
        return [{ id: 1 }, { id: 2 }];
      },
      get: () => {
        clock += queue.shift() ?? 0;
        return { id: 1 };
      },
      run: () => {
        clock += queue.shift() ?? 0;
        return { changes: 1 };
      },
    }),
  };
  installSlowStatementLog(db, {
    thresholdMs: 250,
    now: () => clock,
    onSlow: (report) => reports.push(report),
  });
  return { db, reports };
}

test("a statement under the threshold is not reported", () => {
  const { db, reports } = harness([10]);
  db.prepare("SELECT 1").all();
  expect(reports).toEqual([]);
});

test("a slow statement is reported with its SQL, duration and row count", () => {
  const { db, reports } = harness([900]);
  db.prepare("SELECT * FROM events WHERE session_id = ?").all("s1");

  expect(reports.length).toBe(1);
  expect(reports[0]?.method).toBe("all");
  expect(reports[0]?.durationMs).toBe(900);
  expect(reports[0]?.rows).toBe(2);
  expect(reports[0]?.sql).toBe("SELECT * FROM events WHERE session_id = ?");
});

test("get and run are timed too, without a row count", () => {
  const { db, reports } = harness([400, 500]);
  db.prepare("SELECT id FROM events WHERE dedupe_hash = ?").get("h");
  db.prepare("DELETE FROM events WHERE session_id = ?").run("s1");

  expect(reports.map((report) => report.method)).toEqual(["get", "run"]);
  expect(reports.every((report) => report.rows === undefined)).toBe(true);
});

test("a statement that throws is still reported, since it still held the thread", () => {
  let clock = 0;
  const reports: SlowStatementReport[] = [];
  const db: TimedDatabase = {
    prepare: () => ({
      all: () => [],
      get: () => {
        clock += 700;
        throw new Error("constraint failed");
      },
      run: () => undefined,
    }),
  };
  installSlowStatementLog(db, {
    thresholdMs: 250,
    now: () => clock,
    onSlow: (r) => reports.push(r),
  });

  expect(() => db.prepare("SELECT 1").get()).toThrow("constraint failed");
  expect(reports.length).toBe(1);
  expect(reports[0]?.durationMs).toBe(700);
});

test("SQL is collapsed to one line and truncated", () => {
  const { db, reports } = harness([900]);
  db.prepare(`SELECT\n    *\n  FROM   events\n`).all();
  expect(reports[0]?.sql).toBe("SELECT * FROM events");

  const { db: wide, reports: wideReports } = harness([900]);
  wide.prepare(`SELECT ${"x".repeat(500)}`).all();
  expect(wideReports[0]?.sql.length).toBe(301); // 300 chars + the ellipsis
  expect(wideReports[0]?.sql.endsWith("…")).toBe(true);
});

test("results and arguments pass through the wrapper untouched", () => {
  const seen: unknown[][] = [];
  const clock = 0;
  const db: TimedDatabase = {
    prepare: () => ({
      all: (...params: unknown[]) => {
        seen.push(params);
        return [{ ok: true }];
      },
      get: (...params: unknown[]) => {
        seen.push(params);
        return { ok: true };
      },
      run: (...params: unknown[]) => {
        seen.push(params);
        return { changes: 3 };
      },
    }),
  };
  installSlowStatementLog(db, { thresholdMs: 250, now: () => clock });

  expect(db.prepare("x").all("a", 1)).toEqual([{ ok: true }]);
  expect(db.prepare("x").get("b")).toEqual({ ok: true });
  expect(db.prepare("x").run("c")).toEqual({ changes: 3 });
  expect(seen).toEqual([["a", 1], ["b"], ["c"]]);
});

test("a slow statement reports the daemon frames that ran it", () => {
  // The SQL alone has repeatedly proved insufficient: the same query is reached
  // from several call sites with different needs, and which one is firing
  // decides whether the fix is an index, a bound, or nothing at all.
  let clock = 0;
  const reports: SlowStatementReport[] = [];
  const db: TimedDatabase = {
    prepare: () => ({
      all: () => {
        clock += 900;
        return [];
      },
      get: () => undefined,
      run: () => undefined,
    }),
  };
  installSlowStatementLog(db, {
    thresholdMs: 250,
    now: () => clock,
    onSlow: (r) => reports.push(r),
  });

  function theCallerWeWantNamed() {
    return db.prepare("SELECT * FROM events WHERE session_id = ?").all("s1");
  }
  theCallerWeWantNamed();

  expect(reports.length).toBe(1);
  const callers = reports[0]?.callers ?? [];
  expect(callers.length).toBeGreaterThan(0);
  // File and line of the call site is the part that matters — that is what
  // distinguishes one caller of a shared query from another. A function name is
  // reported when the engine has one and is not depended on here.
  expect(callers[0]).toContain("packages/daemon/src/db/slow-statement-log.test.ts:");
  // Never this module: otherwise every report would name the instrument rather
  // than the code that asked.
  expect(callers.join(" ")).not.toContain("slow-statement-log.ts:1");
  // Paths are shortened to repo-relative so a report stays readable in a log.
  expect(callers.join(" ")).not.toContain("/Users/");
});

test("a fast statement captures no stack at all", () => {
  let clock = 0;
  const reports: SlowStatementReport[] = [];
  const db: TimedDatabase = {
    prepare: () => ({
      all: () => {
        clock += 1;
        return [];
      },
      get: () => undefined,
      run: () => undefined,
    }),
  };
  installSlowStatementLog(db, {
    thresholdMs: 250,
    now: () => clock,
    onSlow: (r) => reports.push(r),
  });

  db.prepare("SELECT 1").all();

  // Building a stack is the expensive part; it must stay off the common path.
  expect(reports).toEqual([]);
});
