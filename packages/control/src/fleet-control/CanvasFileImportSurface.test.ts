import { describe, expect, test } from "bun:test";
import { canvasOwnsFileDrop, canvasOwnsFilePaste } from "../file-import/react";
import { captureCanvasFileDrop, captureCanvasFilePaste } from "./CanvasFileImportSurface";

describe("CanvasFileImportSurface capture ownership", () => {
  test("claims a canvas file drop before scheduling its asynchronous work", () => {
    const calls: string[] = [];
    const event = {
      defaultPrevented: false,
      target: { closest: () => null } as unknown as EventTarget,
      dataTransfer: {
        files: { length: 1 },
        items: [{ kind: "file" }],
        types: ["Files"],
      } as unknown as DataTransfer,
      preventDefault: () => calls.push("prevent-default"),
      stopPropagation: () => calls.push("stop-propagation"),
    };

    expect(captureCanvasFileDrop(event)).toBe(true);
    calls.push("async-enqueue");

    expect(calls).toEqual(["prevent-default", "stop-propagation", "async-enqueue"]);
  });

  test("leaves text paste, editable targets, and non-file drops unclaimed", () => {
    const calls: string[] = [];
    const event = {
      defaultPrevented: false,
      target: { closest: () => ({ tagName: "TEXTAREA" }) } as unknown as EventTarget,
      clipboardData: {
        files: { length: 1 },
        items: [{ kind: "file" }],
        types: ["Files"],
      } as unknown as DataTransfer,
      preventDefault: () => calls.push("prevent-default"),
      stopPropagation: () => calls.push("stop-propagation"),
    };
    const nonFileDrop = {
      defaultPrevented: false,
      target: { closest: () => null } as unknown as EventTarget,
      dataTransfer: {
        files: { length: 0 },
        items: [{ kind: "string" }],
        types: ["text/plain"],
      } as unknown as DataTransfer,
    };
    const plainTextPaste = {
      defaultPrevented: false,
      target: { closest: () => null } as unknown as EventTarget,
      clipboardData: {
        files: { length: 0 },
        items: [{ kind: "string", type: "text/plain" }],
        types: ["text/plain", "text/html"],
      } as unknown as DataTransfer,
      preventDefault: () => calls.push("plain-text-prevent-default"),
      stopPropagation: () => calls.push("plain-text-stop-propagation"),
    };

    expect(captureCanvasFilePaste(event)).toBe(false);
    expect(captureCanvasFilePaste(plainTextPaste)).toBe(false);

    expect(calls).toEqual([]);
    expect(canvasOwnsFileDrop(nonFileDrop)).toBe(false);
    expect(canvasOwnsFilePaste(plainTextPaste)).toBe(false);
  });
});
