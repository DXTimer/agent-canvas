import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SessionActivitySignals } from "./SessionActivitySignals";

test("independent agents and commands stay visible without implying the main agent is working", () => {
  const html = renderToStaticMarkup(
    <SessionActivitySignals
      status="progress"
      label="In progress"
      activity={{ main: false, agents: 2, commands: 3, bounded: false }}
    />,
  );
  expect(html).toContain('aria-label="2 agents running"');
  expect(html).toContain('aria-label="3 background commands running"');
  expect(html).not.toContain('aria-label="Main agent working"');
  expect(html).not.toContain(">In progress<");
});

test("a main-agent spinner can coexist with both kinds of independent work and an input request", () => {
  const html = renderToStaticMarkup(
    <SessionActivitySignals
      status="input"
      label="Needs input"
      activity={{ main: true, agents: 1, commands: 2, bounded: false }}
    />,
  );
  expect(html).toContain('aria-label="Main agent working"');
  expect(html).toContain('aria-label="1 agent running"');
  expect(html).toContain('aria-label="2 background commands running"');
  expect(html).toContain(">Needs input<");
});

test("closed or unavailable sessions cannot animate an old activity checkpoint", () => {
  for (const status of ["stopped", "done", "down", "idle", "review"] as const) {
    const html = renderToStaticMarkup(
      <SessionActivitySignals
        status={status}
        label={status}
        activity={{ main: true, agents: 1, commands: 2, bounded: false }}
      />,
    );
    expect(html.includes('aria-label="Main agent working"')).toBe(false);
    expect(html.includes("agents running")).toBe(false);
  }
});
