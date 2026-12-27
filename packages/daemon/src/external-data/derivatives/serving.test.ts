import { expect, test } from "bun:test";
import { contentDisposition, resourceServingHeaders } from "./serving";

test("serves only allowlisted passive types inline with nosniff", () => {
  expect(
    resourceServingHeaders({
      fileName: "photo.png",
      declaredMediaType: "image/png",
      detectedMediaType: "image/png",
    }),
  ).toMatchObject({
    "content-type": "image/png",
    "content-disposition": expect.stringContaining("inline"),
    "x-content-type-options": "nosniff",
  });

  expect(
    resourceServingHeaders({
      fileName: "data.json",
      declaredMediaType: "application/json",
      detectedMediaType: "application/json",
    }),
  ).toMatchObject({
    "content-type": "application/octet-stream",
    "content-disposition": expect.stringContaining("attachment"),
  });
});

test("forces active, unknown, and mismatched content to download", () => {
  for (const input of [
    {
      fileName: "hostile.html",
      declaredMediaType: "text/html",
      detectedMediaType: "text/html",
    },
    {
      fileName: "hostile.svg",
      declaredMediaType: "image/svg+xml",
      detectedMediaType: "image/svg+xml",
    },
    {
      fileName: "polyglot.png",
      declaredMediaType: "image/png",
      detectedMediaType: "text/html",
    },
    {
      fileName: "unknown.bin",
      declaredMediaType: "application/octet-stream",
      detectedMediaType: "application/octet-stream",
    },
  ]) {
    expect(resourceServingHeaders(input)).toMatchObject({
      "content-type": "application/octet-stream",
      "content-disposition": expect.stringContaining("attachment"),
      "x-content-type-options": "nosniff",
    });
  }
});

test("encodes Unicode filenames without permitting header injection", () => {
  const value = contentDisposition("attachment", '../résumé"\r\nX-Evil: yes.pdf');

  expect(value).toContain("filename*=UTF-8''");
  expect(value).toContain("r%C3%A9sum%C3%A9");
  expect(value).not.toContain("\r");
  expect(value).not.toContain("\n");
  expect(value).not.toContain("..");
});
