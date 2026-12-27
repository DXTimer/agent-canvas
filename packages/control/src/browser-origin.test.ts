import { describe, expect, test } from "bun:test";
import {
  controlAuthorizationHandoffUrl,
  controlAuthorizationRequestId,
  browserPlatformAuthenticatorAvailable,
  browserWebAuthnAvailable,
  canonicalWebAuthnControlUrl,
  controlSourcesHandoffUrl,
  controlRouteState,
  controlRouteUrl,
  controlStartView,
  controlCredentialBackendHandoffUrl,
  controlCredentialBackendSetupRequestId,
} from "./browser-origin";

describe("WebAuthn control origin", () => {
  test("desktop project, canvas and settings selections round-trip without losing a session URL", () => {
    const route = {
      view: "canvas" as const,
      projectId: "project-1",
      canvasId: "canvas-1",
      sessionId: "session-1",
      settings: "voice" as const,
    };
    expect(controlRouteState(controlRouteUrl("http://localhost:4127/", route))).toEqual(route);
    const cleared = controlRouteUrl(controlRouteUrl("http://localhost:4127/", route), {
      view: "sessions",
    });
    expect(controlRouteState(cleared)).toEqual({ view: "sessions" });
  });

  test("the retired settings=1 flag opens the General settings page", () => {
    expect(controlRouteState("http://localhost:4127/?view=sessions&settings=1")).toEqual({
      view: "sessions",
      settings: "general",
    });
  });

  test("rejects ambiguous project and canvas selections", () => {
    expect(
      controlRouteState(
        "http://localhost:4127/?view=canvas&projectId=one&projectId=two&canvasId=%20&settings=unexpected",
      ),
    ).toEqual({ view: "canvas" });
  });

  test.each([
    [
      "http://127.0.0.1:5173/sources?tab=setup#authorization",
      "http://localhost:5173/sources?tab=setup#authorization",
    ],
    ["http://[::1]:5173/", "http://localhost:5173/"],
  ])("canonicalizes loopback IP origin %s", (input, expected) => {
    expect(canonicalWebAuthnControlUrl(input)).toBe(expected);
  });

  test("preserves a valid localhost origin", () => {
    expect(canonicalWebAuthnControlUrl("http://localhost:5173/sources")).toBeUndefined();
  });

  test("requires the browser WebAuthn constructor", () => {
    expect(browserWebAuthnAvailable(undefined)).toBe(false);
    expect(browserWebAuthnAvailable({})).toBe(false);
    expect(browserWebAuthnAvailable(class PublicKeyCredential {})).toBe(true);
  });

  test("requires an actually available user-verifying platform authenticator", async () => {
    expect(await browserPlatformAuthenticatorAvailable(undefined)).toBe(false);
    expect(await browserPlatformAuthenticatorAvailable(class PublicKeyCredential {})).toBe(false);
    expect(
      await browserPlatformAuthenticatorAvailable(
        class PublicKeyCredential {
          static isUserVerifyingPlatformAuthenticatorAvailable() {
            return Promise.resolve(true);
          }
        },
      ),
    ).toBe(true);
    expect(
      await browserPlatformAuthenticatorAvailable(
        class PublicKeyCredential {
          static isUserVerifyingPlatformAuthenticatorAvailable() {
            return Promise.reject(new Error("probe failed"));
          }
        },
      ),
    ).toBe(false);
  });

  test("accepts a validated top-level view handoff", () => {
    expect(controlStartView("http://localhost:5173/?view=sources")).toBe("sources");
    expect(controlStartView("http://localhost:5173/?view=root")).toBe("root");
    expect(controlStartView("http://localhost:5173/?view=workflows")).toBe("workflows");
  });

  test("retires the Work route without dropping a focused session", () => {
    expect(controlStartView("http://localhost:5173/?view=work")).toBe("sessions");
    expect(controlRouteState("http://localhost:5173/?view=work&sessionId=session-1")).toEqual({
      view: "sessions",
      sessionId: "session-1",
    });
  });

  test("moves old Workstreams bookmarks to the independent procedure route", () => {
    const oldUrl =
      "http://localhost:5173/?view=work&workflowRunId=procedure-1&sessionId=session-1&token=keep#selection";
    const route = controlRouteState(oldUrl);
    expect(controlStartView(oldUrl)).toBe("workflows");
    expect(route).toEqual({
      view: "workflows",
      procedureRunId: "procedure-1",
      workflowSection: "procedures",
      sessionId: "session-1",
    });
    const canonical = controlRouteUrl(oldUrl, route);
    expect(controlRouteState(canonical)).toEqual(route);
    const url = new URL(canonical);
    expect(url.searchParams.has("workflowRunId")).toBe(false);
    expect(url.searchParams.get("token")).toBe("keep");
    expect(url.hash).toBe("#selection");
  });

  test("keeps the PR-readiness list selected after its inspector is closed", () => {
    const route = { view: "workflows" as const, workflowSection: "procedures" as const };
    const url = controlRouteUrl(
      "http://localhost:5173/?view=workflows&procedureRunId=procedure-1&workflowRunId=run-1",
      route,
    );
    expect(controlRouteState(url)).toEqual(route);
    expect(new URL(url).searchParams.has("procedureRunId")).toBe(false);
    expect(new URL(url).searchParams.has("workflowRunId")).toBe(false);
  });

  test("authored workflow navigation clears procedure routing", () => {
    const route = { view: "workflows" as const, workflowId: "workflow-1", workflowRunId: "run-1" };
    const url = controlRouteUrl(
      "http://localhost:5173/?view=workflows&workflowSection=procedures&procedureRunId=procedure-1",
      route,
    );
    expect(controlRouteState(url)).toEqual(route);
    expect(new URL(url).searchParams.has("procedureRunId")).toBe(false);
    expect(new URL(url).searchParams.has("workflowSection")).toBe(false);
  });

  test.each(["%20", "one&workflowRunId=two", "a".repeat(257)])(
    "does not migrate invalid legacy procedure ids: %s",
    (id) => {
      expect(controlRouteState(`http://localhost:5173/?view=work&workflowRunId=${id}`)).toEqual({
        view: "sessions",
      });
    },
  );

  test.each(["%20", "one&procedureRunId=two", "a".repeat(257)])(
    "rejects invalid new procedure ids: %s",
    (id) => {
      expect(
        controlRouteState(`http://localhost:5173/?view=workflows&procedureRunId=${id}`),
      ).toEqual({
        view: "workflows",
      });
    },
  );

  test("ignores missing, unknown, and duplicate-prefix view values", () => {
    expect(controlStartView("http://localhost:5173/")).toBeUndefined();
    expect(controlStartView("http://localhost:5173/?view=admin")).toBeUndefined();
    expect(controlStartView("http://localhost:5173/?view=sources-extra")).toBeUndefined();
  });

  test("restores a complete route with safe defaults for historical and unknown URLs", () => {
    expect(
      controlRouteState(
        "http://localhost:5173/?view=workflows&workflowId=change-summary&workflowRunId=run-1&workflowExtractionId=extraction-1",
      ),
    ).toEqual({
      view: "workflows",
      workflowId: "change-summary",
      workflowRunId: "run-1",
      workflowExtractionId: "extraction-1",
    });
    expect(
      controlRouteState(
        "http://localhost:5173/app?view=canvas&canvas=tldraw&sessionId=session-1#selection",
      ),
    ).toEqual({ view: "canvas", sessionId: "session-1" });
    expect(controlRouteState("http://localhost:5173/legacy?view=admin")).toEqual({
      view: "root",
    });
    expect(controlRouteState("http://localhost:5173/legacy")).toEqual({
      view: "root",
    });
    expect(controlRouteState("http://localhost:5173/?view=canvas")).toEqual({
      view: "canvas",
    });
  });

  test("ignores empty, duplicate, and oversized focused session ids", () => {
    expect(controlRouteState("http://localhost:5173/?sessionId=%20")).toEqual({
      view: "root",
    });
    expect(controlRouteState("http://localhost:5173/?sessionId=one&sessionId=two")).toEqual({
      view: "root",
    });
    expect(controlRouteState(`http://localhost:5173/?sessionId=${"a".repeat(257)}`)).toEqual({
      view: "root",
    });
  });

  test("serializes view routes while preserving unrelated URL state", () => {
    expect(
      controlRouteUrl("http://localhost:5173/legacy?token=keep&view=fleet#selection", {
        view: "library",
        sessionId: "session-1",
        workflowId: "change-summary",
        workflowExtractionId: "extraction-1",
      }),
    ).toBe(
      "http://localhost:5173/legacy?token=keep&view=library&sessionId=session-1&workflowId=change-summary&workflowExtractionId=extraction-1#selection",
    );
    expect(
      controlRouteUrl("http://localhost:5173/?view=sessions&token=keep", {
        view: "canvas",
      }),
    ).toBe("http://localhost:5173/?view=canvas&token=keep");
    expect(
      controlRouteUrl("http://localhost:5173/?view=canvas&canvas=custom", {
        view: "canvas",
      }),
    ).toBe("http://localhost:5173/?view=canvas");
    expect(
      controlRouteUrl("http://localhost:5173/?view=canvas&canvas=tldraw&sessionId=stale", {
        view: "sessions",
      }),
    ).toBe("http://localhost:5173/?view=sessions");
  });

  test("selects one exact bounded authorization request from a handoff", () => {
    expect(
      controlAuthorizationRequestId(
        "http://localhost:5173/?view=sources&authorizationRequestId=request-1",
      ),
    ).toBe("request-1");
    expect(controlAuthorizationRequestId("http://localhost:5173/?view=sources")).toBeUndefined();
    expect(
      controlAuthorizationRequestId(
        "http://localhost:5173/?authorizationRequestId=one&authorizationRequestId=two",
      ),
    ).toBeNull();
    expect(
      controlAuthorizationRequestId(
        `http://localhost:5173/?authorizationRequestId=${"a".repeat(257)}`,
      ),
    ).toBeNull();
  });

  test("builds a minimal exact-request human-control handoff", () => {
    expect(
      controlAuthorizationHandoffUrl(
        "http://localhost:5173/sources?view=fleet&ignored=true#fragment",
        "request-1",
      ),
    ).toBe("http://localhost:5173/?view=sources&authorizationRequestId=request-1");
  });

  test("builds a minimal Sources handoff for approvals without an authorization request", () => {
    expect(
      controlSourcesHandoffUrl(
        "http://localhost:5173/sources?view=fleet&authorizationRequestId=stale#fragment",
      ),
    ).toBe("http://localhost:5173/?view=sources");
  });

  test("binds one credential-backend request into a minimal external-browser handoff", () => {
    const handoff = controlCredentialBackendHandoffUrl(
      "http://localhost:5173/ignored?authorizationRequestId=stale#fragment",
      "backend-request-1",
    );
    expect(handoff).toBe(
      "http://localhost:5173/?view=sources&credentialBackendSetupRequestId=backend-request-1",
    );
    expect(controlCredentialBackendSetupRequestId(handoff)).toBe("backend-request-1");
    expect(
      controlCredentialBackendSetupRequestId(
        "http://localhost:5173/?credentialBackendSetupRequestId=one&credentialBackendSetupRequestId=two",
      ),
    ).toBeNull();
  });
});

test("the open source and the Library tab and item are part of the route", () => {
  const route = controlRouteState(
    "http://localhost:5173/?view=library&libraryTab=mcp&libraryItem=github&sourceId=src-1",
  );
  expect(route).toMatchObject({
    view: "library",
    libraryTab: "mcp",
    libraryItem: "github",
    sourceId: "src-1",
  });
  expect(
    controlRouteState("http://localhost:5173/?view=library&libraryTab=presets").libraryTab,
  ).toBe(undefined);
  const url = new URL(
    controlRouteUrl("http://localhost:5173/?libraryItem=old", {
      view: "sources",
      sourceId: "src-2",
    }),
  );
  expect(url.searchParams.get("sourceId")).toBe("src-2");
  expect(url.searchParams.has("libraryItem")).toBe(false);
});

test("approval handoffs that still say view=sources open the matching Settings section", () => {
  expect(
    controlRouteState("http://localhost/?view=sources&authorizationRequestId=r1").settings,
  ).toBe("connections");
  expect(
    controlRouteState("http://localhost/?view=sources&credentialBackendSetupRequestId=c1").settings,
  ).toBe("credentials");
  expect(controlRouteState("http://localhost/?view=sources&sourceTab=connections").settings).toBe(
    "connections",
  );
  expect(controlRouteState("http://localhost/?view=sources").settings).toBeUndefined();
  expect(
    new URL(
      controlRouteUrl("http://localhost/?sourceTab=connections", { view: "sources" }),
    ).searchParams.has("sourceTab"),
  ).toBe(false);
});
