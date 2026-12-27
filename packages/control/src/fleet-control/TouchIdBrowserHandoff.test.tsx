import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { TouchIdBrowserHandoff } from "./TouchIdBrowserHandoff";
import { CredentialBackendPanel } from "./CredentialBackendPanel";

const bridgeDescriptor = Object.getOwnPropertyDescriptor(globalThis, "__TAURI__");
const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
afterEach(() => {
  for (const [key, descriptor] of [
    ["__TAURI__", bridgeDescriptor],
    ["window", windowDescriptor],
  ] as const) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

describe("Touch ID browser handoff", () => {
  test("native credential setup hands off only the request ID without mounting credential fields", () => {
    Object.defineProperty(globalThis, "__TAURI__", {
      configurable: true,
      value: { core: { invoke() {} } },
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: {
          href: "http://localhost:4201/?view=settings&credentialBackendSetupRequestId=request-1&unrelated=discard-me",
        },
      },
    });
    const markup = renderToStaticMarkup(<CredentialBackendPanel hosts={[]} />);
    expect(markup).toContain("Continue in browser");
    expect(markup).toContain("view=sources&amp;credentialBackendSetupRequestId=request-1");
    expect(markup).not.toContain("discard-me");
    expect(markup).not.toContain('type="password"');
    expect(markup).not.toContain("Client secret");
  });

  test("always renders an exact selectable Safari/Chrome fallback", () => {
    const markup = renderToStaticMarkup(
      <TouchIdBrowserHandoff
        handoffUrl="http://localhost:5173/?view=sources&authorizationRequestId=request-1"
        ariaLabel="Human authorization handoff URL"
      />,
    );

    expect(markup).toContain('data-testid="touch-id-browser-handoff"');
    expect(markup).toContain("offers a QR code or reports no local passkey");
    expect(markup).toContain("Safari or Chrome");
    expect(markup).toContain('aria-label="Human authorization handoff URL"');
    expect(markup).toContain('aria-label="Copy code"');
    expect(markup).toContain('data-language="text"');
    expect(markup).toContain(
      "http://localhost:5173/?view=sources&amp;authorizationRequestId=request-1",
    );
  });
});
