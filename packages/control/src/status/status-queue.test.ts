import { expect, test } from "bun:test";
import { StatusQueue, type StatusQueueInput } from "./status-queue";

const warning = (key = "connection", payload = "detail"): StatusQueueInput<string> => ({
  key,
  source: "Workspace",
  title: "Disconnected",
  status: "warning",
  payload,
});

test("duplicates share a row and remain active until all owners clear", () => {
  const queue = new StatusQueue<string>();
  queue.publish("first", warning("connection", "first action"));
  queue.publish("second", warning("connection", "second action"));
  expect(queue.getSnapshot()).toHaveLength(1);
  queue.release("second");
  expect(queue.getSnapshot()[0]).toMatchObject({ active: true, payload: "first action" });
  queue.release("first");
  expect(queue.getSnapshot()[0]).toMatchObject({ active: false, unread: true });
});

test("brief notices stay in recent history and become unread again on recurrence", () => {
  let time = 1;
  const queue = new StatusQueue<string>(50, () => time++);
  queue.publish("connection", warning());
  queue.markRead();
  queue.release("connection");
  expect(queue.getSnapshot()[0]).toMatchObject({ active: false, unread: false, updatedAt: 1 });
  queue.publish("connection", warning());
  expect(queue.getSnapshot()).toHaveLength(1);
  expect(queue.getSnapshot()[0]).toMatchObject({ active: true, unread: true, updatedAt: 2 });
});

test("polling refreshes actions without changing order or undoing dismissal", () => {
  const queue = new StatusQueue<string>();
  queue.publish("first", warning("first"));
  queue.publish("second", warning("second"));
  queue.markRead();
  queue.dismiss("first");
  queue.publish("first", warning("first", "fresh action"));
  expect(queue.getSnapshot().map((entry) => entry.key)).toEqual(["second", "first"]);
  expect(queue.getSnapshot()[1]).toMatchObject({
    dismissed: true,
    unread: false,
    payload: "fresh action",
  });
});

test("a change in severity wakes a dismissed notice", () => {
  const queue = new StatusQueue<string>();
  queue.publish("first", warning());
  queue.dismiss("connection");
  queue.publish("first", { ...warning(), status: "error" });
  expect(queue.getSnapshot()[0]).toMatchObject({ unread: true, dismissed: false, status: "error" });
});

test("a changed message archives its previous value and clear recent retains live issues", () => {
  const queue = new StatusQueue<string>();
  queue.publish("first", warning("old"));
  queue.publish("first", warning("new"));
  expect(queue.getSnapshot().map(({ key, active }) => ({ key, active }))).toEqual([
    { key: "new", active: true },
    { key: "old", active: false },
  ]);
  queue.clearRecent();
  expect(queue.getSnapshot()).toHaveLength(1);
  expect(queue.getSnapshot()[0].key).toBe("new");
});

test("bounds recent history while keeping every live notice", () => {
  const queue = new StatusQueue<string>(2);
  for (let index = 0; index < 5; index++) queue.publish(String(index), warning(String(index)));
  expect(queue.getSnapshot()).toHaveLength(5);
  for (let index = 0; index < 4; index++) queue.release(String(index));
  expect(queue.getSnapshot()).toHaveLength(3);
  expect(
    queue
      .getSnapshot()
      .filter((entry) => entry.active)
      .map((entry) => entry.key),
  ).toEqual(["4"]);
});

test("viewer notices disappear when resolved instead of accumulating in recent history", () => {
  const queue = new StatusQueue<string>();
  queue.publish("terminal", { ...warning(), retainInHistory: false });
  expect(queue.getSnapshot()[0]).toMatchObject({ active: true, unread: true });
  queue.release("terminal");
  expect(queue.getSnapshot()).toEqual([]);
  queue.publish("terminal", { ...warning(), retainInHistory: false });
  expect(queue.getSnapshot()[0]).toMatchObject({ active: true, unread: true });
});

test("viewer notices remain while another visible owner still needs them", () => {
  const queue = new StatusQueue<string>();
  const transient = { ...warning(), retainInHistory: false };
  queue.publish("first", transient);
  queue.publish("second", { ...transient, payload: "second action" });
  queue.release("first");
  expect(queue.getSnapshot()[0]).toMatchObject({ active: true, payload: "second action" });
  queue.release("second");
  expect(queue.getSnapshot()).toEqual([]);
});

test("a viewer changing notices does not leave its previous connection state in history", () => {
  const queue = new StatusQueue<string>();
  queue.publish("terminal", { ...warning("connecting"), retainInHistory: false });
  queue.publish("terminal", { ...warning("disconnected"), retainInHistory: false });
  expect(queue.getSnapshot().map((entry) => entry.key)).toEqual(["disconnected"]);
  queue.release("terminal");
  expect(queue.getSnapshot()).toEqual([]);
});
