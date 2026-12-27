import { useEffect, useState } from "react";
import type { EnvironmentCheckout } from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { LayoutContent } from "@astryxdesign/core/Layout";
import { Selector } from "@astryxdesign/core/Selector";
import { VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { projectEnvironmentApi } from "../data/client-project-environments";
import { ProjectEnvironmentEditor } from "./ProjectEnvironmentEditor";

export function renderSecretsView(v: { sec: { projectId: string } }) {
  return <SecretsView key={v.sec.projectId} projectId={v.sec.projectId} />;
}
export function SecretsView({ projectId }: { projectId: string }) {
  const [checkouts, setCheckouts] = useState<EnvironmentCheckout[]>([]);
  const [selected, setSelected] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void projectEnvironmentApi
      .list(projectId)
      .then((value) => {
        if (active) setCheckouts(value);
      })
      .catch((reason) => {
        if (active) setError(String(reason));
      });
    return () => {
      active = false;
    };
  }, [projectId]);
  // Existing project frame owns navigation. One scrolling 960px content column;
  // actions wrap and field grids stack down to 360px. No separate secrets console.
  return (
    <LayoutContent padding={4} isScrollable>
      <VStack gap={4} width="100%" maxWidth={960}>
        <Heading level={2}>Project environments</Heading>
        <Text>
          Choose the checkout whose .agent-canvas/environments.json should be used. Infisical holds
          shared values; local overrides and preview resources remain local.
        </Text>
        {error && (
          <Banner status="error" title="Environment discovery failed" description={error} />
        )}
        <Selector
          label="Checkout on this host"
          placeholder="Select a checkout"
          value={selected}
          options={checkouts.map((item) => ({
            value: item.id,
            label: `${item.path} · ${item.branch}`,
          }))}
          onChange={setSelected}
          width="100%"
        />
        {!checkouts.length && !error && (
          <Text type="supporting">
            No checkout is available on this host. Open Agent Canvas on the consuming host or set up
            the project here.
          </Text>
        )}
        {selected && <ProjectEnvironmentEditor key={selected} checkoutId={selected} />}
      </VStack>
    </LayoutContent>
  );
}
