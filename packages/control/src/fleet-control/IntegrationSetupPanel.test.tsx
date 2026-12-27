import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { renderIntegrationApprovalPanelsForTest } from "./IntegrationSetupPanel";

test("renders Astryx approval reviews without invoking authorization actions", () => {
  const markup = renderToStaticMarkup(renderIntegrationApprovalPanelsForTest());

  expect(markup).toContain("Reuse a host credential");
  expect(markup).toContain("Approve with Touch ID and reuse");
  expect(markup).toContain("Software installation · this host only");
  expect(markup).toContain("Approve with Touch ID and install");
  expect(markup).toContain("Human authorization");
  expect(markup).toContain("Authorize and store on this Mac");
  expect(markup).toContain("astryx-radio-list");
  expect(markup).toContain("astryx-list");
});
