import { expect, test } from "bun:test";
import { oauthCallbackQuerySchema } from "./integrations-oauth";

test("oauthCallbackQuerySchema accepts a valid state/code pair", () => {
  expect(oauthCallbackQuerySchema.parse({ state: "state-1", code: "code-1" })).toEqual({
    state: "state-1",
    code: "code-1",
  });
});

test("oauthCallbackQuerySchema accepts the route's empty-string defaults for missing params", () => {
  // The route builds this object from `url.searchParams.get(...) ?? ""` —
  // mirror that exact defaulting so the schema never rejects what the
  // handler already produces today (mechanical migration, no behavior
  // change).
  expect(oauthCallbackQuerySchema.parse({ state: "", code: "" })).toEqual({
    state: "",
    code: "",
  });
});

test("oauthCallbackQuerySchema rejects a non-string state or code", () => {
  expect(() => oauthCallbackQuerySchema.parse({ state: 123, code: "code-1" })).toThrow();
  expect(() => oauthCallbackQuerySchema.parse({ state: "state-1", code: null })).toThrow();
});

test("oauthCallbackQuerySchema rejects a missing field", () => {
  expect(() => oauthCallbackQuerySchema.parse({ state: "state-1" })).toThrow();
});
