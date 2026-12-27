import { expect, test } from "bun:test";
import { SourceControlService } from "./service";

const reference = {
  kind: "bitbucket" as const,
  host: "bitbucket.org",
  repository: "berkeleylab/upcxx",
};

test("Bitbucket inline comments preserve new-side and old-side native line numbers", async () => {
  const values = [
    { id: 1, content: { raw: "New side" }, inline: { path: "install", to: 47, from: null } },
    { id: 2, content: { raw: "Old side" }, inline: { path: "install", to: null, from: 46 } },
    { id: 3, content: { raw: "File comment" }, inline: { path: "install", to: null, from: null } },
    { id: 4, content: { raw: "Invalid location" }, inline: { path: "install", to: 0, from: -1 } },
  ];
  const service = new SourceControlService({
    resolveCredentials: () => undefined,
    fetch: (async () => Response.json({ values })) as unknown as typeof fetch,
  });
  const page = await service.listComments(reference, 134);
  expect(page.items.map(({ path, line }) => ({ path, line }))).toEqual([
    { path: "install", line: 47 },
    { path: "install", line: 46 },
    { path: "install", line: undefined },
    { path: "install", line: undefined },
  ]);
});

test.skipIf(process.env.AGENT_CANVAS_LIVE_BITBUCKET !== "1")(
  "READ-ONLY real populated Bitbucket comment history and pagination",
  async () => {
    const service = new SourceControlService({
      resolveCredentials: () => undefined,
      fetch: ((input, init) => {
        if (init?.method !== "GET") throw new Error("Live acceptance only permits GET");
        return fetch(input, init);
      }) as typeof fetch,
    });
    const first = await service.listComments(reference, 134);
    expect(first.items.length).toBe(50);
    expect(first.nextPage).toBe(2);
    const second = await service.listComments(reference, 134, first.nextPage);
    expect(second.items.length).toBe(50);
    expect(new Set([...first.items, ...second.items].map((item) => item.id)).size).toBe(100);
    expect(first.items.find((item) => item.id === "119933426")).toMatchObject({
      path: "install",
      line: 47,
    });
    expect(first.items.some((item) => item.author && item.body.length > 0)).toBe(true);
    console.log(
      JSON.stringify({
        provider: "Bitbucket Cloud 2.0",
        repository: reference.repository,
        pullRequest: 134,
        commentsRead: first.items.length + second.items.length,
        inlineComment: "119933426",
        path: "install",
        line: 47,
        authentication: "none",
        writes: 0,
      }),
    );
  },
  60_000,
);
