import { expect, test } from "bun:test";
import { IdleResource } from "./idle-resource";

const wait = () => new Promise((resolve) => setTimeout(resolve, 40));
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("idle models unload once, while in-flight inference and warm reuse retain ownership", async () => {
  let loads = 0;
  const disposed: number[] = [];
  const resource = new IdleResource(
    async () => ++loads,
    async (value) => {
      disposed.push(value);
    },
    10,
    (error) => {
      throw error;
    },
  );
  const inference = deferred();
  const active = resource.use(async (value) => {
    await inference.promise;
    return value;
  });
  expect(await resource.use(async (value) => value)).toBe(1);
  await wait();
  expect(disposed).toEqual([]);
  inference.resolve();
  await active;
  expect(await resource.use(async (value) => value)).toBe(1);
  await wait();
  expect(disposed).toEqual([1]);
  expect(await resource.use(async (value) => value)).toBe(2);
  await wait();
  expect(disposed).toEqual([1, 2]);
});

test("a new load waits for asynchronous disposal and failed loads can retry", async () => {
  let loads = 0;
  const disposing = deferred();
  const resource = new IdleResource(
    async () => {
      loads += 1;
      if (loads === 1) throw new Error("load failed");
      return loads;
    },
    async () => disposing.promise,
    10,
    (error) => {
      throw error;
    },
  );
  await expect(resource.use(async (value) => value)).rejects.toThrow("load failed");
  expect(await resource.use(async (value) => value)).toBe(2);
  await wait();
  const next = resource.use(async (value) => value);
  await wait();
  expect(loads).toBe(2);
  disposing.resolve();
  expect(await next).toBe(3);
});
