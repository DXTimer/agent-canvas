import { expect, test } from "bun:test";
import { SynchronizedOutputEndParser } from "./synchronizedOutput";

const end = "\x1b[?2026l";
const begin = "\x1b[?2026h";

test("finds each completed redraw before the next redraw in the same chunk", () => {
  const parser = new SynchronizedOutputEndParser();
  const first = `${begin}first${end}`;
  const second = `${begin}second${end}`;
  expect(parser.write(`${first}${second}${begin}pending`)).toEqual([
    first.length,
    first.length + second.length,
  ]);
});

test("retains a completion marker across every string or binary chunk boundary", () => {
  for (const binary of [false, true]) {
    for (let split = 1; split < end.length; split += 1) {
      const parser = new SynchronizedOutputEndParser();
      const encode = (text: string) => (binary ? new TextEncoder().encode(text) : text);
      expect(parser.write(encode(`${begin}screen${end.slice(0, split)}`))).toEqual([]);
      expect(parser.write(encode(`${end.slice(split)}${begin}pending`))).toEqual([
        end.length - split,
      ]);
    }
  }
});

test("handles one-byte chunks and mixed string and binary writes", () => {
  const parser = new SynchronizedOutputEndParser();
  for (const char of end.slice(0, -1)) expect(parser.write(char)).toEqual([]);
  expect(parser.write(new Uint8Array([end.charCodeAt(end.length - 1)]))).toEqual([1]);
});

test("ignores starts and other modes and recovers after an interrupted marker", () => {
  const parser = new SynchronizedOutputEndParser();
  expect(parser.write(`${begin}\x1b[?2025l\x1b[?2026x`)).toEqual([]);
  expect(parser.write(`\x1b[?20${end}`)).toEqual([5 + end.length]);
});

test("reset discards a partial marker from the previous terminal stream", () => {
  const parser = new SynchronizedOutputEndParser();
  parser.write(end.slice(0, -1));
  parser.reset();
  expect(parser.write("l")).toEqual([]);
  expect(parser.write(end)).toEqual([end.length]);
});
