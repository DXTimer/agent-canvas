import { strict as assert } from "node:assert";
import test from "node:test";

import { focusSessionBody, scheduleSessionFocusRequest } from "./session-body-focus";

test("returning to the list cancels focus and remounting cannot replay the old request", () => {
  const pending = new Map<number, () => void>();
  let timerId = 0;
  let panelOpens = 0;
  let focuses = 0;
  const options = {
    request: 1,
    ownsKeyboard: true,
    cancelledRequest: { current: 0 },
    prepare: () => {
      panelOpens++;
    },
    focus: () => {
      focuses++;
    },
    schedule: (callback: () => void) => {
      pending.set(++timerId, callback);
      return timerId;
    },
    cancel: (timer: number) => {
      pending.delete(timer);
    },
  };
  const cleanup = scheduleSessionFocusRequest(options);
  assert.equal(panelOpens, 1);
  assert.equal(pending.size, 2);

  // React cleans up the effect when ownership changes or the view unmounts.
  cleanup?.();
  assert.equal(pending.size, 0);
  assert.equal(focuses, 0);

  // A new component instance receives the parent's old, nonzero request.
  options.cancelledRequest = { current: 0 };
  options.ownsKeyboard = false;
  scheduleSessionFocusRequest(options);
  assert.equal(panelOpens, 1);
  assert.equal(pending.size, 0);

  // Clicking session chrome claims ownership but must not reopen the panel.
  options.ownsKeyboard = true;
  scheduleSessionFocusRequest(options);
  assert.equal(panelOpens, 1);
  assert.equal(pending.size, 0);

  // A fresh Enter still opens and focuses the session.
  options.request++;
  scheduleSessionFocusRequest(options);
  assert.equal(panelOpens, 2);
  for (const callback of pending.values()) callback();
  assert.equal(focuses, 2);
});

/**
 * A DOM stand-in: `focusSessionBody` only ever queries and focuses, so the
 * selector semantics can be modelled without a real document.
 */
function fakeRoot(nodes: { selector: string; control: string }[]) {
  const focused: string[] = [];
  const root = {
    querySelector(selector: string) {
      const hit = nodes.find((node) => selector.includes(node.selector));
      if (!hit) return null;
      // The terminal query returns the focusable element directly; the
      // data-attribute queries return a wrapper we then search for a control.
      if (selector.includes("data-terminal-input")) {
        return { focus: () => focused.push(hit.control) };
      }
      return {
        querySelector: () => ({ focus: () => focused.push(hit.control) }),
      };
    },
  } as unknown as HTMLElement;
  return { root, focused };
}

test("a session with a terminal focuses the terminal", () => {
  const { root, focused } = fakeRoot([
    { selector: "data-terminal-input", control: "terminal" },
    { selector: "follow-up", control: "follow-up" },
  ]);
  assert.equal(focusSessionBody(root, true), true);
  assert.deepEqual(focused, ["terminal"]);
});

test("a hidden terminal is skipped for the composer", () => {
  // The primary pane stays mounted under display:none, so only the
  // :not([aria-hidden]) match counts as a real target.
  const { root, focused } = fakeRoot([{ selector: "follow-up", control: "follow-up" }]);
  assert.equal(focusSessionBody(root, true), true);
  assert.deepEqual(focused, ["follow-up"]);
});

test("a pending question wins over the follow-up box", () => {
  const { root, focused } = fakeRoot([
    { selector: "user-input", control: "answer" },
    { selector: "follow-up", control: "follow-up" },
  ]);
  assert.equal(focusSessionBody(root, false), true);
  assert.deepEqual(focused, ["answer"], "the question is what the user must answer");
});

test("a pending approval focuses Approve when nothing is being asked", () => {
  const { root, focused } = fakeRoot([
    { selector: "approval-approve", control: "approve" },
    { selector: "follow-up", control: "follow-up" },
  ]);
  assert.equal(focusSessionBody(root, false), true);
  assert.deepEqual(focused, ["approve"]);
});

test("a body with nothing focusable reports failure so the caller can retry", () => {
  const { root, focused } = fakeRoot([]);
  assert.equal(focusSessionBody(root, true), false);
  assert.deepEqual(focused, []);
  assert.equal(focusSessionBody(null, true), false);
});

test("live provider controls take focus before request history has loaded", () => {
  for (const target of ["user-input", "approval-approve"]) {
    const { root, focused } = fakeRoot([
      { selector: target, control: target },
      { selector: "follow-up", control: "follow-up" },
    ]);
    assert.equal(focusSessionBody(root, false), true);
    assert.deepEqual(focused, [target]);
  }
});

test("without live provider controls, focus returns to the available composer", () => {
  const { root, focused } = fakeRoot([{ selector: "follow-up", control: "follow-up" }]);
  assert.equal(focusSessionBody(root, false), true);
  assert.deepEqual(focused, ["follow-up"]);
});
