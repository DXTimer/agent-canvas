import { expect, test } from "bun:test";
import { imagePresentationSize } from "./image-presentation";

test("image presentation sizing respects intrinsic aspect ratio within canvas bounds", () => {
  expect(imagePresentationSize(1_200, 800)).toEqual({ width: 520, height: 347 });
  expect(imagePresentationSize(400, 800)).toEqual({ width: 260, height: 520 });
  expect(imagePresentationSize(64, 64)).toEqual({ width: 320, height: 320 });
});

test("image presentation sizing keeps extreme and missing dimensions usable", () => {
  expect(imagePresentationSize(4_000, 200)).toEqual({ width: 520, height: 173 });
  expect(imagePresentationSize()).toEqual({ width: 440, height: 300 });
});
