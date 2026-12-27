import type { ReactNode } from "react";
import { Text } from "@astryxdesign/core/Text";

export function RootMessageLabel({ children }: { children: ReactNode }) {
  return (
    <Text type="supporting" color="secondary">
      {children}
    </Text>
  );
}
