import type { ReactNode } from "react";
import { Center } from "@astryxdesign/core/Center";
import { VStack } from "@astryxdesign/core/Stack";

/** Shared frame budget for the reading surface and both initial/follow-up composers. */
export function CodingConversationColumn({
  children,
  gap = 0,
}: {
  children: ReactNode;
  gap?: 0 | 2 | 3 | 4 | 6;
}) {
  return (
    <Center axis="horizontal" width="100%">
      <VStack className="coding-conversation-column" width="100%" maxWidth={768} gap={gap}>
        {children}
      </VStack>
    </Center>
  );
}
