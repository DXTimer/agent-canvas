import { describe, expect, test } from "bun:test";
import { canvasOwnsFileDrop, canvasOwnsFilePaste, claimCanvasFileImportEvent } from "./react";

describe("canvas file paste ownership", () => {
  test("does not claim paste handled by an editor or another listener", () => {
    const editorTarget = { closest: () => ({ tagName: "TEXTAREA" }) } as unknown as EventTarget;
    const clipboardData = {
      files: { length: 1 },
      items: [{ kind: "file" }],
      types: ["Files"],
    } as unknown as DataTransfer;
    expect(
      canvasOwnsFilePaste({
        defaultPrevented: false,
        target: editorTarget,
        clipboardData,
      }),
    ).toBe(false);
    expect(
      canvasOwnsFilePaste({
        defaultPrevented: true,
        target: { closest: () => null } as unknown as EventTarget,
        clipboardData,
      }),
    ).toBe(false);
  });

  test("claims a file paste owned by the canvas", () => {
    expect(
      canvasOwnsFilePaste({
        defaultPrevented: false,
        target: { closest: () => null } as unknown as EventTarget,
        clipboardData: {
          files: { length: 1 },
          items: [{ kind: "file" }],
          types: ["Files"],
        } as unknown as DataTransfer,
      }),
    ).toBe(true);
  });

  test("does not claim a plain text or HTML paste", () => {
    expect(
      canvasOwnsFilePaste({
        defaultPrevented: false,
        target: { closest: () => null } as unknown as EventTarget,
        clipboardData: {
          files: { length: 0 },
          items: [{ kind: "string", type: "text/plain" }],
          types: ["text/plain", "text/html"],
        } as unknown as DataTransfer,
      }),
    ).toBe(false);
  });

  test("only claims file drops outside editable targets", () => {
    const fileDrop = {
      defaultPrevented: false,
      target: { closest: () => null } as unknown as EventTarget,
      dataTransfer: {
        files: { length: 0 },
        items: [{ kind: "file" }],
        types: ["Files"],
      } as unknown as DataTransfer,
    };
    expect(canvasOwnsFileDrop(fileDrop)).toBe(true);
    expect(
      canvasOwnsFileDrop({
        ...fileDrop,
        dataTransfer: {
          files: { length: 0 },
          items: [{ kind: "string" }],
          types: ["text/plain"],
        } as unknown as DataTransfer,
      }),
    ).toBe(false);
    expect(
      canvasOwnsFileDrop({
        ...fileDrop,
        target: { closest: () => ({ tagName: "TEXTAREA" }) } as unknown as EventTarget,
      }),
    ).toBe(false);
  });

  test("claims a file transfer synchronously before acquisition", () => {
    const calls: string[] = [];
    claimCanvasFileImportEvent({
      preventDefault: () => calls.push("prevent-default"),
      stopPropagation: () => calls.push("stop-propagation"),
    });
    calls.push("enqueue");
    expect(calls).toEqual(["prevent-default", "stop-propagation", "enqueue"]);
  });
});
