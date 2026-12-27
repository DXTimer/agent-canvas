import { afterEach, expect, test } from "bun:test";
import {
  configureSqlTimeBudget,
  countSqlCompilation,
  countSqlTime,
  resetSqlTimeBudget,
  type SqlTimeWindow,
} from "./sql-time-budget";

afterEach(resetSqlTimeBudget);
function fixture() {
  resetSqlTimeBudget();
  const reports: (SqlTimeWindow & { windowMs: number })[] = [];
  configureSqlTimeBudget({
    onOverBudget: (window, windowMs) => reports.push({ ...window, windowMs }),
  });
  return reports;
}

test("a long statement is charged to the window it blocked, including the first statement", () => {
  const reports = fixture();
  countSqlTime(8404, () => 8504);
  expect(reports).toEqual([{ sqlMs: 8404, statements: 1, compilations: 0, windowMs: 8404 }]);
  countSqlTime(6069, () => 15424);
  expect(reports.at(-1)).toEqual({ sqlMs: 6069, statements: 1, compilations: 0, windowMs: 6920 });
  expect(reports.every((window) => window.sqlMs <= window.windowMs)).toBe(true);
});

test("a boundary-crossing statement includes earlier fast statements without taxing the next window", () => {
  const reports = fixture();
  countSqlTime(100, () => 100);
  countSqlTime(8404, () => 9000);
  expect(reports).toEqual([{ sqlMs: 8504, statements: 2, compilations: 0, windowMs: 9000 }]);
  countSqlTime(10, () => 10000);
  expect(reports).toHaveLength(1);
});

test("a slow compilation is reported when it finishes and is not counted again as execution", () => {
  const reports = fixture();
  countSqlCompilation(2000, () => 2100);
  expect(reports).toEqual([{ sqlMs: 2000, statements: 0, compilations: 1, windowMs: 2000 }]);
  countSqlTime(5, () => 3100);
  expect(reports).toHaveLength(1);
});

test("many sub-threshold statements still report their aggregate SQL budget", () => {
  const reports = fixture();
  countSqlCompilation(0, () => 0);
  for (let n = 1; n <= 1000; n++) countSqlTime(0.5, () => n);
  expect(reports).toEqual([{ sqlMs: 500, statements: 1000, compilations: 1, windowMs: 1000 }]);
});
