import { expect, test } from "bun:test";
import { assertContentBlobReadAuthorized } from "./http-routes";

const allowedOrigins = ["http://localhost:5173"];

test("content blobs require an approved browser origin for unsigned loopback reads", () => {
  expect(() =>
    assertContentBlobReadAuthorized({
      origin: "https://attacker.example",
      signedHostId: "",
      allowedOrigins,
      allowedSourceSensitivities: [],
      blobSensitivities: [],
    }),
  ).toThrow("approved browser origin");

  expect(() =>
    assertContentBlobReadAuthorized({
      origin: "http://localhost:5173",
      signedHostId: "",
      allowedOrigins,
      allowedSourceSensitivities: [],
      blobSensitivities: [],
    }),
  ).not.toThrow();

  expect(() =>
    assertContentBlobReadAuthorized({
      origin: "",
      referer: "http://localhost:5173/canvas/one",
      fetchSite: "same-origin",
      signedHostId: "",
      allowedOrigins,
      allowedSourceSensitivities: [],
      blobSensitivities: [],
    }),
  ).not.toThrow();

  for (const request of [
    { referer: "https://attacker.example/canvas", fetchSite: "same-site" },
    { referer: "http://localhost:5173/canvas/one", fetchSite: "cross-site" },
    { referer: undefined, fetchSite: "same-origin" },
  ]) {
    expect(() =>
      assertContentBlobReadAuthorized({
        origin: "",
        ...request,
        signedHostId: "",
        allowedOrigins,
        allowedSourceSensitivities: [],
        blobSensitivities: [],
      }),
    ).toThrow("approved browser origin");
  }
});

test("content blobs fail closed against a paired host's sensitivity policy", () => {
  expect(() =>
    assertContentBlobReadAuthorized({
      origin: "",
      signedHostId: "worker-1",
      allowedOrigins,
      allowedSourceSensitivities: ["public", "internal"],
      blobSensitivities: ["internal", "restricted"],
    }),
  ).toThrow("not authorized");

  expect(() =>
    assertContentBlobReadAuthorized({
      origin: "",
      signedHostId: "worker-1",
      allowedOrigins,
      allowedSourceSensitivities: ["internal", "restricted"],
      blobSensitivities: ["internal", "restricted"],
    }),
  ).not.toThrow();

  expect(() =>
    assertContentBlobReadAuthorized({
      origin: "",
      signedHostId: "worker-1",
      allowedOrigins,
      allowedSourceSensitivities: ["public", "internal", "confidential", "restricted"],
      blobSensitivities: [],
    }),
  ).toThrow("not authorized");
});
