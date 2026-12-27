import { expect, test } from "bun:test";
import { SourceControlService } from "./service";

for (const kind of ["gitea", "forgejo"] as const) {
  test(`${kind} preserves the native absolute file line rather than interpreting it as a diff offset`, async () => {
    // Shape captured from actual official Gitea 1.27.3 and Forgejo 16.0.5 servers.
    const native = {
      id: 17,
      body: "Line 70 anchor proof",
      path: "anchor.txt",
      position: 70,
      original_position: 0,
      diff_hunk:
        "@@ -68,3 +68,3 @@\n unchanged line 68\n unchanged line 69\n-unchanged line 70\n+changed line 70",
    };
    const service = new SourceControlService({
      hosts: { "forge.example": kind },
      resolveCredentials: () => undefined,
      fetch: (async (input: Parameters<typeof fetch>[0]) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith("/reviews/1/comments"))
          return Response.json([
            native,
            { ...native, id: 18, position: 0, original_position: 70 },
            { ...native, id: 19, position: 0, original_position: 0 },
          ]);
        if (path.endsWith("/reviews"))
          return Response.json([{ id: 1, state: "COMMENT", comments_count: 3 }]);
        return Response.json([]);
      }) as unknown as typeof fetch,
    });
    const result = await service.listComments(
      { kind, host: "forge.example", repository: "owner/repo" },
      1,
    );
    expect(result.items.map(({ path, line }) => ({ path, line }))).toEqual([
      { path: "anchor.txt", line: 70 },
      { path: "anchor.txt", line: 70 },
      { path: "anchor.txt", line: undefined },
    ]);
  });
}

test("GitLab new-side, old-side and non-inline discussions preserve available line locations", async () => {
  const positions = [
    { new_path: "anchor.txt", new_line: 70, old_line: null },
    { new_path: "anchor.txt", new_line: null, old_line: 69 },
    undefined,
  ];
  const service = new SourceControlService({
    hosts: { "gitlab.example": "gitlab" },
    resolveCredentials: () => undefined,
    fetch: (async () =>
      Response.json(
        positions.map((position, index) => ({
          id: `thread-${index}`,
          notes: [{ id: index, body: "Review", position }],
        })),
      )) as unknown as typeof fetch,
  });
  const result = await service.listComments(
    { kind: "gitlab", host: "gitlab.example", repository: "owner/repo" },
    1,
  );
  expect(result.items.map(({ path, line }) => ({ path, line }))).toEqual([
    { path: "anchor.txt", line: 70 },
    { path: "anchor.txt", line: 69 },
    { path: undefined, line: undefined },
  ]);
});
