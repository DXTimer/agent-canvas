import { expect, test } from "bun:test";

import { speakableText, splitIntoUtterances, utterancesForMessage } from "./speech-text";

test("a fenced code block is announced by language, never read out", () => {
  const spoken = speakableText(
    "Here is the fix:\n\n```ts\nconst answer = 42;\n```\n\nRun the tests after applying it.",
  );

  expect(spoken).toContain("ts code block.");
  expect(spoken).not.toContain("const answer");
  expect(spoken).not.toContain("```");
});

test("an unlabelled fence still announces itself", () => {
  expect(speakableText("```\nnpm install\n```")).toBe("Code block.");
});

test("link text survives and the URL does not", () => {
  const spoken = speakableText("See [the migration notes](https://example.com/notes/deep/path).");

  expect(spoken).toBe("See the migration notes.");
});

test("a bare URL is reduced to one spoken word", () => {
  expect(speakableText("Open https://example.com/a/b?c=d now")).toBe("Open link now");
});

test("markdown scaffolding is stripped and list items gain a pause", () => {
  const spoken = speakableText(
    "## Summary\n\n- **Fixed** the `reconnect` path\n- Left `store.ts` alone\n\n---\n\nDone.",
  );

  expect(spoken).toBe("Summary.\n\nFixed the reconnect path.\nLeft store.ts alone.\n\nDone.");
});

test("checkbox list items lose the box", () => {
  expect(speakableText("- [ ] wire the daemon\n- [x] land the migration")).toBe(
    "wire the daemon.\nland the migration.",
  );
});

test("a table row is read as its cells, and the separator row is dropped", () => {
  const spoken = speakableText("| Host | State |\n| --- | --- |\n| mini | online |");

  expect(spoken).toBe("Host, State.\nmini, online.");
});

test("a prose line without terminal punctuation is not given a false stop", () => {
  expect(speakableText("the reconnect path now retries\nbefore it gives up.")).toBe(
    "the reconnect path now retries\nbefore it gives up.",
  );
});

test("prose about generics survives the HTML tag strip", () => {
  expect(speakableText("It returns Array<T> for every host.")).toBe(
    "It returns Array<T> for every host.",
  );
  expect(speakableText("Promise<string> is fine too.")).toBe("Promise<string> is fine too.");
  expect(speakableText("Line one<br>line two.")).toBe("Line oneline two.");
});

test("utterances break on sentence boundaries and stay under the cap", () => {
  const text = "One sentence here. Another sentence there. A third to finish the thought.";
  const chunks = splitIntoUtterances(text, 40);

  expect(chunks).toEqual([
    "One sentence here.",
    "Another sentence there.",
    "A third to finish the thought.",
  ]);
});

test("short sentences pack together up to the cap", () => {
  expect(splitIntoUtterances("Yes. No. Maybe.", 220)).toEqual(["Yes. No. Maybe."]);
});

test("paragraphs never merge into one utterance", () => {
  expect(splitIntoUtterances("First.\n\nSecond.", 220)).toEqual(["First.", "Second."]);
});

test("a sentence longer than the cap splits on word boundaries", () => {
  const chunks = splitIntoUtterances("alpha bravo charlie delta echo foxtrot", 16);

  expect(chunks.every((chunk) => chunk.length <= 16)).toBe(true);
  expect(chunks.join(" ")).toBe("alpha bravo charlie delta echo foxtrot");
});

test("a single word longer than the cap is sliced rather than dropped", () => {
  const chunks = splitIntoUtterances("aaaaaaaaaa", 4);

  expect(chunks).toEqual(["aaaa", "aaaa", "aa"]);
});

test("empty and whitespace-only text produce nothing to speak", () => {
  expect(utterancesForMessage("")).toEqual([]);
  expect(utterancesForMessage("   \n\n  ")).toEqual([]);
  expect(utterancesForMessage("---")).toEqual([]);
});
