import { expect, test } from "bun:test";
import { SourceControlService } from "./service";

const repository = { kind: "gitlab" as const, host: "gitlab.example", repository: "owner/repo" };
const head = "a".repeat(40),
  changed = "b".repeat(40);
function fixture(options: { drift?: boolean; missing?: boolean; ambiguous?: boolean } = {}) {
  const writes: Array<Record<string, unknown>> = [];
  let diffRead = false;
  const service = new SourceControlService({
    hosts: { "gitlab.example": "gitlab" },
    resolveCredentials: () => ({ token: "contract-only" }),
    fetch: (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = new URL(String(input));
      if (init?.method === "POST") {
        writes.push(JSON.parse(String(init.body)));
        return Response.json({ id: "discussion" });
      }
      if (url.pathname.endsWith("/diffs")) {
        diffRead = true;
        if (url.searchParams.get("page") === "1")
          return Response.json(
            Array.from({ length: 100 }, (_, i) => ({
              old_path: `file-${i}`,
              new_path: `file-${i}`,
            })),
            { headers: { "x-next-page": "2" } },
          );
        if (options.ambiguous)
          return Response.json([
            { old_path: "before.txt", new_path: "after.txt" },
            { old_path: "other.txt", new_path: "after.txt" },
          ]);
        return Response.json(
          options.missing
            ? []
            : [{ old_path: "before.txt", new_path: "after.txt", renamed_file: true }],
        );
      }
      const revision = options.drift && diffRead ? changed : head;
      return Response.json({
        iid: 1,
        state: "opened",
        sha: revision,
        title: "Rename",
        source_branch: "feature",
        target_branch: "main",
        diff_refs: { head_sha: revision, base_sha: "c".repeat(40), start_sha: "d".repeat(40) },
      });
    }) as typeof fetch,
  });
  return { service, writes };
}
for (const side of ["old", "new"] as const)
  test(`GitLab renamed ${side}-side position resolves both native paths across diff pages`, async () => {
    const { service, writes } = fixture();
    await service.submitReview(repository, 1, {
      expectedHeadSha: head,
      body: "Review rename",
      inline: { path: "after.txt", side, line: 70 },
    });
    expect(writes).toHaveLength(1);
    expect(writes[0]?.position).toEqual({
      position_type: "text",
      head_sha: head,
      base_sha: "c".repeat(40),
      start_sha: "d".repeat(40),
      old_path: "before.txt",
      new_path: "after.txt",
      [`${side}_line`]: 70,
    });
  });
for (const options of [{ drift: true }, { missing: true }, { ambiguous: true }])
  test(`GitLab refuses unresolved or changed renamed position before POST ${JSON.stringify(options)}`, async () => {
    const { service, writes } = fixture(options);
    await expect(
      service.submitReview(repository, 1, {
        expectedHeadSha: head,
        body: "Review rename",
        inline: { path: "after.txt", side: "new", line: 70 },
      }),
    ).rejects.toThrow();
    expect(writes).toHaveLength(0);
  });

test("GitLab stale expected head refuses renamed comment before dispatch", async () => {
  const { service, writes } = fixture();
  await expect(
    service.submitReview(repository, 1, {
      expectedHeadSha: changed,
      body: "Stale rename",
      inline: { path: "after.txt", side: "old", line: 70 },
    }),
  ).rejects.toThrow("changed since review");
  expect(writes).toHaveLength(0);
});
