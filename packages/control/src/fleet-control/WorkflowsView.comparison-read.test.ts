import { expect, test } from "bun:test";
import { createComparisonRequestFence } from "./WorkflowsView";

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  return { promise: new Promise<Value>((done) => (resolve = done)), resolve };
}

test("a detail response cannot overwrite a newer detail request", async () => {
  const fence = createComparisonRequestFence();
  fence.invalidate('["workflow-1","proposal-1"]');
  const first = fence.begin('["workflow-1","proposal-1"]');
  const second = fence.begin('["workflow-1","proposal-1"]');
  const firstResponse = deferred<string>();
  const secondResponse = deferred<string>();
  const applied: string[] = [];
  const apply = async (request: typeof first, response: Promise<string>) => {
    const value = await response;
    if (fence.isCurrent(request)) applied.push(value);
  };
  const firstLoad = apply(first, firstResponse.promise);
  const secondLoad = apply(second, secondResponse.promise);

  secondResponse.resolve("newer detail");
  await secondLoad;
  firstResponse.resolve("older detail");
  await firstLoad;

  expect(applied).toEqual(["newer detail"]);
});

test("a response cannot repopulate comparison state after a scope change", async () => {
  const fence = createComparisonRequestFence();
  fence.invalidate('["workflow-1","proposal-1"]');
  const request = fence.begin('["workflow-1","proposal-1"]');
  const response = deferred<string>();
  const applied: string[] = [];
  const load = response.promise.then((value) => {
    if (fence.isCurrent(request)) applied.push(value);
  });

  fence.invalidate('["workflow-1","proposal-2"]');
  response.resolve("old proposal receipt");
  await load;

  expect(applied).toEqual([]);
});
