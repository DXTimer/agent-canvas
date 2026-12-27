import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { renderSecretsView } from "./SecretsView";
test("secrets view selects an explicit checkout, without canonical machines or file syncing", () => {
  const markup = renderToStaticMarkup(renderSecretsView({ sec: { projectId: "project" } }));
  expect(markup).toContain("Project environments");
  expect(markup).toContain("Checkout on this host");
  expect(markup).not.toContain("Canonical");
  expect(markup).not.toContain("Sync all machines");
});
