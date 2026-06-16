import { test } from "node:test";
import assert from "node:assert/strict";
import { LineSplitter } from "./framing.js";

test("splits on LF only", () => {
  const s = new LineSplitter();
  assert.deepEqual(s.push('{"a":1}\n{"b":2}\n'), ['{"a":1}', '{"b":2}']);
});

test("buffers partial lines across chunks", () => {
  const s = new LineSplitter();
  assert.deepEqual(s.push('{"a":'), []);
  assert.deepEqual(s.push('1}\n'), ['{"a":1}']);
});

test("strips trailing CR (accepts \\r\\n)", () => {
  const s = new LineSplitter();
  assert.deepEqual(s.push('{"a":1}\r\n'), ['{"a":1}']);
});

test("does NOT split on U+2028 / U+2029 inside JSON strings", () => {
  const s = new LineSplitter();
  // A JSON string containing a line-separator must survive intact.
  const line = '{"text":"line1\u2028line2\u2029end"}';
  assert.deepEqual(s.push(line + "\n"), [line]);
});

test("ignores empty lines", () => {
  const s = new LineSplitter();
  assert.deepEqual(s.push("\n\n{\"a\":1}\n\n"), ['{"a":1}']);
});

test("pending exposes unterminated tail", () => {
  const s = new LineSplitter();
  s.push('{"a":1}\n{"partial":');
  assert.equal(s.pending, '{"partial":');
});
