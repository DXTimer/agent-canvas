import { useEffect, useState } from "react";
import type { FilesystemContextRecord } from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Layout, LayoutContent, LayoutHeader } from "@astryxdesign/core/Layout";
import { Link } from "@astryxdesign/core/Link";
import { VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { loadWorkContext } from "../data/client-work";

export function WorkContextDetails({ contextId }: { contextId: string }) {
  const [context, setContext] = useState<FilesystemContextRecord | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    loadWorkContext(contextId, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setContext(value);
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted)
          setError(failure instanceof Error ? failure.message : "Could not read context.");
      });
    return () => controller.abort();
  }, [contextId]);
  return (
    <Layout
      height="fill"
      header={
        <LayoutHeader hasDivider padding={4}>
          <Heading level={1}>Context record</Heading>
        </LayoutHeader>
      }
      content={
        <LayoutContent padding={4} label="Context details" role="region">
          <VStack gap={3} style={{ overflowWrap: "anywhere" }}>
            <Link href="?view=root" isStandalone>
              Back to root
            </Link>
            {error ? (
              <Banner status="error" title="Context unavailable" description={error} />
            ) : context ? (
              <>
                <Heading level={2}>{context.label}</Heading>
                <Text type="code">{context.path}</Text>
                <Text>Context {context.id}</Text>
                <Text>Host {context.hostId}</Text>
                <Text>Type: {context.type.replaceAll("_", " ")}</Text>
                {context.ownerSessionId && <Text>Owner session: {context.ownerSessionId}</Text>}
                {context.createdFromContextId && (
                  <Text>Source context: {context.createdFromContextId}</Text>
                )}
                {context.cleanupPolicy && <Text>Cleanup policy: {context.cleanupPolicy}</Text>}
              </>
            ) : (
              <Text>Loading context…</Text>
            )}
          </VStack>
        </LayoutContent>
      }
    />
  );
}
