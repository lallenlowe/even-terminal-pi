import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveBind } from "./bind.js";

test("no --bind keeps the historic wildcard", () => {
  assert.equal(resolveBind(undefined, { running: false }), "0.0.0.0");
});

test("a literal address passes through", () => {
  assert.equal(resolveBind("127.0.0.1", { running: false }), "127.0.0.1");
});

test("'tailscale' resolves to the tailnet IPv4", () => {
  assert.equal(resolveBind("tailscale", { running: true, ip: "100.64.0.1" }), "100.64.0.1");
});

test("'tailscale' without a tailnet address fails loudly instead of widening to 0.0.0.0", () => {
  assert.throws(() => resolveBind("tailscale", { running: false, error: "not logged in" }), /not logged in/);
});
