import { strict as assert } from "node:assert";
import test from "node:test";
import { deriveSessionTitle, SESSION_TITLE_MAX_LENGTH } from "./sessions";

test("deriveSessionTitle keeps a readable first sentence", () => {
  assert.equal(
    deriveSessionTitle(
      "Our session naming sucks. Let's use an adapter or find a better way to derive it.",
    ),
    "Our session naming sucks",
  );
});

test("deriveSessionTitle removes prompt and markdown boilerplate", () => {
  assert.equal(
    deriveSessionTitle("## Please improve the session naming flow"),
    "Improve the session naming flow",
  );
  assert.equal(deriveSessionTitle("- fix flaky provider tests"), "Fix flaky provider tests");
  assert.equal(deriveSessionTitle("```ts\nconst value = 1\n```"), "Const value = 1");
});

test("deriveSessionTitle preserves intentional product casing", () => {
  assert.equal(deriveSessionTitle("iOS session recovery"), "iOS session recovery");
});

test("deriveSessionTitle supplies a fallback and caps long titles", () => {
  assert.equal(deriveSessionTitle("   \n"), "Untitled session");
  const title = deriveSessionTitle(`Investigate ${"provider behavior ".repeat(12)}`);
  assert.ok(title.length <= SESSION_TITLE_MAX_LENGTH);
  assert.ok(title.endsWith("…"));
});
