import { expect, test } from "bun:test";
import {
  contentPresentationIsVisualFirst,
  contentPresentationLocksAspectRatio,
  contentPresentationSize,
} from "./content-presentation-size";

test("content presentation families have useful visual-first geometry", () => {
  expect(contentPresentationSize("video")).toEqual({ width: 480, height: 270 });
  expect(contentPresentationSize("pdf")).toEqual({ width: 360, height: 480 });
  expect(contentPresentationSize("audio")).toEqual({ width: 460, height: 150 });
  expect(contentPresentationIsVisualFirst("directory")).toBe(true);
  expect(contentPresentationIsVisualFirst("unknown")).toBe(false);
  expect(contentPresentationLocksAspectRatio("pdf")).toBe(true);
  expect(contentPresentationLocksAspectRatio("text")).toBe(false);
});
