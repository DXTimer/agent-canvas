import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { WorkspaceSurface } from "./WorkspaceSurface";

test("unvisited destinations do not evaluate render factories", () => {
  const markup = renderToStaticMarkup(
    <WorkspaceSurface visible={false}>
      {() => {
        throw new Error("Hidden destination was built");
      }}
    </WorkspaceSurface>,
  );
  expect(markup).toBe("");
});

test("visible destinations render deferred content and retain ordinary element children", () => {
  expect(
    renderToStaticMarkup(
      <WorkspaceSurface visible>
        {() => <input aria-label="Deferred draft" defaultValue="draft" />}
      </WorkspaceSurface>,
    ),
  ).toContain('aria-label="Deferred draft"');
  expect(
    renderToStaticMarkup(
      <WorkspaceSurface visible>
        <input aria-label="Existing draft" defaultValue="draft" />
      </WorkspaceSurface>,
    ),
  ).toContain('aria-label="Existing draft"');
});
