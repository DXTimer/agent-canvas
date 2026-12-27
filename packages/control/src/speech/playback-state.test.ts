import { expect, test } from "bun:test";

import {
  isPausedIn,
  isPreparingIn,
  positionOf,
  reducePlayback,
  speakingKeyOf,
  type PlaybackState,
} from "./playback-state";

const requested = (key: string): PlaybackState => reducePlayback(null, { type: "request", key });

const playing = (key: string): PlaybackState =>
  reducePlayback(requested(key), { type: "started", key });

test("a requested playback is preparing, not yet playing", () => {
  const state = requested("s:1");

  expect(speakingKeyOf(state)).toBe("s:1");
  expect(isPreparingIn(state)).toBe(true);
});

// The bug this file exists for: the spinner has to clear when sound starts.
test("the engine reporting real sound clears the preparing spinner", () => {
  const state = playing("s:1");

  expect(speakingKeyOf(state)).toBe("s:1");
  expect(isPreparingIn(state)).toBe(false);
});

test("finishing clears the controller entirely", () => {
  expect(reducePlayback(playing("s:1"), { type: "finished", key: "s:1" })).toBeNull();
});

test("stopping mid-prepare clears it, so a cancelled download leaves no spinner", () => {
  expect(reducePlayback(requested("s:1"), { type: "stopped" })).toBeNull();
});

test("a stale callback from a replaced playback cannot disturb the current one", () => {
  const current = requested("s:2");

  // The engine for the abandoned "s:1" playback still reports start and end.
  expect(reducePlayback(current, { type: "started", key: "s:1" })).toEqual(current);
  expect(reducePlayback(current, { type: "finished", key: "s:1" })).toEqual(current);
});

test("starting a new playback while one prepares replaces it outright", () => {
  const state = reducePlayback(requested("s:1"), { type: "request", key: "s:2" });

  expect(speakingKeyOf(state)).toBe("s:2");
  expect(isPreparingIn(state)).toBe(true);
});

test("a start for a key that is no longer active is ignored when silent", () => {
  expect(reducePlayback(null, { type: "started", key: "s:1" })).toBeNull();
});

// -- Transport -------------------------------------------------------------

test("pausing records where playback got to", () => {
  const state = reducePlayback(playing("s:1"), {
    type: "paused",
    key: "s:1",
    positionSeconds: 42,
  });

  expect(isPausedIn(state)).toBe(true);
  expect(positionOf(state)).toBe(42);
  expect(isPreparingIn(state)).toBe(false);
});

test("resuming a paused playback returns it to playing without losing the position", () => {
  const paused = reducePlayback(playing("s:1"), {
    type: "paused",
    key: "s:1",
    positionSeconds: 42,
  });

  const state = reducePlayback(paused, { type: "resumed", key: "s:1" });

  expect(isPausedIn(state)).toBe(false);
  expect(speakingKeyOf(state)).toBe("s:1");
  expect(positionOf(state)).toBe(42);
});

// A Kokoro download can take a minute. Pausing it would leave a spinner that
// nothing ever clears, because no sound is coming to clear it.
test("a playback that has not made a sound yet cannot be paused", () => {
  const preparing = requested("s:1");

  const state = reducePlayback(preparing, { type: "paused", key: "s:1", positionSeconds: 3 });

  expect(state).toEqual(preparing);
  expect(isPreparingIn(state)).toBe(true);
});

// The engine announces its first sound asynchronously, so `started` can arrive
// after the listener has already pressed pause.
test("a late start does not un-pause a playback the listener stopped", () => {
  const paused = reducePlayback(playing("s:1"), {
    type: "paused",
    key: "s:1",
    positionSeconds: 5,
  });

  const state = reducePlayback(paused, { type: "started", key: "s:1" });

  expect(isPausedIn(state)).toBe(true);
  expect(positionOf(state)).toBe(5);
});

test("seeking moves the committed position without changing the phase", () => {
  const paused = reducePlayback(playing("s:1"), {
    type: "paused",
    key: "s:1",
    positionSeconds: 42,
  });

  const state = reducePlayback(paused, { type: "seeked", key: "s:1", positionSeconds: 27 });

  expect(positionOf(state)).toBe(27);
  expect(isPausedIn(state)).toBe(true);
});

test("restart returns to the top and plays, from paused or from playing alike", () => {
  const paused = reducePlayback(playing("s:1"), {
    type: "paused",
    key: "s:1",
    positionSeconds: 42,
  });

  for (const start of [playing("s:1"), paused]) {
    const state = reducePlayback(start, { type: "restarted", key: "s:1" });
    expect(positionOf(state)).toBe(0);
    expect(isPausedIn(state)).toBe(false);
    expect(speakingKeyOf(state)).toBe("s:1");
  }
});

test("a transport event for a replaced playback is ignored", () => {
  const current = playing("s:2");

  expect(reducePlayback(current, { type: "paused", key: "s:1", positionSeconds: 9 })).toEqual(
    current,
  );
  expect(reducePlayback(current, { type: "resumed", key: "s:1" })).toEqual(current);
  expect(reducePlayback(current, { type: "seeked", key: "s:1", positionSeconds: 9 })).toEqual(
    current,
  );
});

// Coming back to a half-heard reply is the complaint the transport exists for.
test("a request can carry the point a half-heard message should resume from", () => {
  const state = reducePlayback(null, { type: "request", key: "s:1", positionSeconds: 42 });

  expect(positionOf(state)).toBe(42);
  expect(isPreparingIn(state)).toBe(true);
});
