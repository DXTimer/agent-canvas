import { Banner } from "@astryxdesign/core/Banner";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import { VStack } from "@astryxdesign/core/Stack";
import { Button } from "@astryxdesign/core/Button";
import { isDesktop, platform } from "../platform";
import { useState } from "react";

export function TouchIdBrowserHandoff({
  handoffUrl,
  ariaLabel,
  description = "A Touch ID credential may only be available to the browser profile where it was registered. If this browser offers a QR code or reports no local passkey, open this exact URL in Safari or Chrome on the credential host.",
}: {
  handoffUrl: string;
  ariaLabel: string;
  description?: string;
}) {
  const [error, setError] = useState("");
  return (
    <VStack gap={2} data-testid="touch-id-browser-handoff" aria-label={ariaLabel}>
      <Banner
        status="warning"
        title="Continue in the credential browser"
        description={description}
      />
      {isDesktop() && (
        <Button
          label="Continue in browser"
          variant="primary"
          onClick={() =>
            void platform.openApproval(handoffUrl).catch((failure) => setError(String(failure)))
          }
        />
      )}
      {error && <Banner status="error" title="Could not open browser" description={error} />}
      <CodeBlock code={handoffUrl} language="text" size="sm" width="100%" isWrapped hasCopyButton />
    </VStack>
  );
}
