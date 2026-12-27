import { useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { platform } from "../platform";

// Official native installers: neither recipe requires a package manager or Node.
// Installation and account authorization stay in the provider's own local flow.
const providers = {
  claude: {
    name: "Claude Code",
    install: "curl -fsSL https://claude.ai/install.sh | bash",
    login: '"$HOME/.local/bin/claude" auth login',
    verify: '"$HOME/.local/bin/claude" --version\n"$HOME/.local/bin/claude" auth status --text',
    docs: "https://code.claude.com/docs/en/setup",
  },
  codex: {
    name: "Codex",
    install: "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
    login: '"$HOME/.local/bin/codex" login',
    verify: '"$HOME/.local/bin/codex" --version\n"$HOME/.local/bin/codex" login status',
    docs: "https://developers.openai.com/codex/cli",
  },
} as const;

export function ProviderSetupGuide({ showCodex = true }: { showCodex?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<keyof typeof providers>("claude");
  const [error, setError] = useState("");
  const provider = providers[selected];
  return (
    <VStack gap={3}>
      <HStack gap={3} wrap="wrap" vAlign="center">
        <Heading level={2}>Provider setup</Heading>
        <Button
          label={
            expanded
              ? "Hide setup guide"
              : showCodex
                ? "Set up Claude Code or Codex"
                : "Set up Claude Code"
          }
          variant="secondary"
          onClick={() => setExpanded(!expanded)}
        />
      </HStack>
      <Text color="secondary">
        Use an existing signed-in {showCodex ? "provider" : "Claude Code installation"}, or install
        it on your Mac. Agent Canvas itself includes its runtime; no Bun, Node, or source checkout
        is needed.
      </Text>
      {expanded && (
        <VStack gap={4}>
          {showCodex && (
            <SegmentedControl
              label="Provider setup instructions"
              value={selected}
              onChange={(value) => {
                setSelected(value as keyof typeof providers);
                setError("");
              }}
            >
              <SegmentedControlItem value="claude" label="Claude Code" />
              <SegmentedControlItem value="codex" label="Codex" />
            </SegmentedControl>
          )}
          <VStack gap={2}>
            <Heading level={3}>1. Install {provider.name}</Heading>
            <Text>
              Open Terminal from Applications → Utilities. Copy this command, paste it into
              Terminal, and press Return. Skip installation if this provider already works on your
              Mac.
            </Text>
            <CodeBlock
              title="Native Mac installer"
              code={provider.install}
              isWrapped
              width="100%"
            />
            <Button
              label={`Read official ${provider.name} instructions`}
              variant="ghost"
              onClick={() =>
                void platform
                  .openExternal(provider.docs)
                  .catch((failure) => setError(String(failure)))
              }
            />
          </VStack>
          <VStack gap={2}>
            <Heading level={3}>2. Sign in to your account</Heading>
            <Text>
              Run this in Terminal and complete the provider’s browser sign-in. Your account must
              have access to {provider.name}. Existing provider credentials stay in their local
              credential store.
            </Text>
            <CodeBlock title="Account sign-in" code={provider.login} isWrapped width="100%" />
          </VStack>
          <VStack gap={2}>
            <Heading level={3}>3. Check the connection</Heading>
            <CodeBlock
              title="Version and account status"
              code={provider.verify}
              isWrapped
              width="100%"
            />
            <Text>
              After these checks succeed, close this panel and choose New session. Select this Mac
              and {provider.name}, then send a short message. A reply confirms the account works
              with Agent Canvas. If the provider is not yet listed, finish local work and restart
              the daemon from Fleet.
            </Text>
            <Text type="supporting" color="secondary">
              These paths apply to the native installers above. For an existing custom installation,
              use its executable path. For a remote host, install and sign in on that host using the
              provider’s instructions for its operating system.
            </Text>
          </VStack>
          {error && (
            <Banner
              status="error"
              title="Could not open provider instructions"
              description={error}
            />
          )}
        </VStack>
      )}
    </VStack>
  );
}
