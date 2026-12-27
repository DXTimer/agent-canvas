import React from "react";
import { Button } from "@astryxdesign/core/Button";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { List, ListItem } from "@astryxdesign/core/List";
import { Section } from "@astryxdesign/core/Section";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { sourceControlClient as client, type LocalGitStatus } from "../data/client-source-control";
import { CodeDraftGenerator } from "./CodeDraftGenerator";

export function LocalCommitPanel({ sessionId }: { sessionId: string }) {
  const [status, setStatus] = React.useState<LocalGitStatus>();
  const [staged, setStaged] = React.useState<Awaited<ReturnType<typeof client.stagedDiff>>>();
  const [title, setTitle] = React.useState(""),
    [body, setBody] = React.useState("");
  const [busy, setBusy] = React.useState(false),
    [notice, setNotice] = React.useState("");
  const refresh = React.useCallback(async () => {
    const [next, diff] = await Promise.all([
      client.gitStatus(sessionId),
      client.stagedDiff(sessionId),
    ]);
    setStatus(next);
    setStaged(diff);
    setNotice("");
  }, [sessionId]);
  React.useEffect(() => {
    void refresh().catch((error: unknown) =>
      setNotice(error instanceof Error ? error.message : String(error)),
    );
  }, [refresh]);
  const act = async (action: () => Promise<unknown>, successNotice?: string) => {
    setBusy(true);
    try {
      await action();
      await refresh();
      if (successNotice) setNotice(successNotice);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section padding={3} paddingBlock={2} dividers={["bottom"]}>
      <Collapsible
        defaultIsOpen={false}
        trigger={
          <Text type="supporting" weight="medium">
            Stage & commit
          </Text>
        }
      >
        <VStack gap={3}>
          {notice && <Text type="supporting">{notice}</Text>}
          <List density="compact" hasDividers>
            {status?.files.map((file) => (
              <ListItem
                key={file.path}
                label={file.path}
                description={`Index ${file.index}; working tree ${file.worktree}`}
                endContent={
                  <HStack gap={1}>
                    <Button
                      size="sm"
                      label="Stage"
                      isDisabled={busy || file.worktree === " "}
                      onClick={() => {
                        void act(() => client.stage(sessionId, [file.path], status.headSha));
                      }}
                    />
                    <Button
                      size="sm"
                      label="Unstage"
                      isDisabled={busy || file.index === " " || file.index === "?"}
                      onClick={() => {
                        void act(() => client.stage(sessionId, [file.path], status.headSha, true));
                      }}
                    />
                  </HStack>
                }
              />
            ))}
          </List>
          <TextInput label="Commit title" value={title} onChange={setTitle} />
          <TextArea label="Commit description" value={body} onChange={setBody} rows={3} />
          <CodeDraftGenerator
            sessionId={sessionId}
            kind="commit"
            draft={{ title, body }}
            loadContext={async () => {
              const diff = await client.stagedDiff(sessionId);
              setStaged(diff);
              if (!diff.patch)
                throw new Error("Stage the intended files before generating a commit message.");
              if (diff.truncated)
                throw new Error("The staged diff is too large. Narrow the staged changes first.");
              return { revision: diff.indexTree, text: diff.patch };
            }}
            onGenerated={(result, original) => {
              setTitle((current) => (current === original.title ? result.title : current));
              setBody((current) => (current === original.body ? result.body : current));
            }}
          />
          <HStack gap={2} wrap="wrap">
            <Button
              label="Refresh local changes"
              size="sm"
              isDisabled={busy}
              onClick={() => {
                void act(async () => {});
              }}
            />
            <Button
              label="Commit staged changes"
              size="sm"
              isDisabled={busy || !staged?.patch || !title.trim()}
              onClick={() => {
                if (!staged) return;
                void act(async () => {
                  await client.commit(
                    sessionId,
                    [title.trim(), body.trim()].filter(Boolean).join("\n\n"),
                    staged.headSha,
                    staged.indexTree,
                  );
                }, "Committed the reviewed staged changes.");
              }}
            />
          </HStack>
        </VStack>
      </Collapsible>
    </Section>
  );
}
