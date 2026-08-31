import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./server.js";
import { emit } from "./bus.js";
import type { EvenProvider } from "../even/events.js";

// Integration test of the HTTP surface using a fake provider (no pi spawn).
// We verify auth, REST routes, and that emit()'d events reach an SSE client.

let base = "";
let close: () => Promise<void>;
const TOKEN = "secret";

before(async () => {
  // Patch: startServer builds its own provider, but we want a fake. Instead we
  // exercise the real provider's REST shape via endpoints that don't spawn pi
  // (info/sessions/status/messages) + emit() straight onto the bus for SSE.
  const s = await startServer({ port: 0, token: TOKEN, cwd: "/tmp" });
  base = `http://127.0.0.1:${s.port}`;
  close = s.close;
  // sanity: provider exists & is the right shape
  const p: EvenProvider = s.provider;
  assert.equal(typeof p.prompt, "function");
});

after(async () => {
  await close?.();
});

test("health is open (no auth)", async () => {
  const r = await fetch(`${base}/health`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
});

test("api requires token", async () => {
  const r = await fetch(`${base}/api/info`);
  assert.equal(r.status, 401);
});

test("api/info returns provider info with token", async () => {
  const r = await fetch(`${base}/api/info?token=${TOKEN}`);
  assert.equal(r.status, 200);
  const info = (await r.json()) as { provider: string };
  // We present as "claude" on the wire so the Even app shows our sessions.
  assert.equal(info.provider, "claude");
});

test("Bearer header also authenticates", async () => {
  const r = await fetch(`${base}/api/info`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(r.status, 200);
});

test("status 404 for unknown session", async () => {
  const r = await fetch(`${base}/api/status?token=${TOKEN}&sessionId=nope`);
  assert.equal(r.status, 404);
});

test("messages returns buffered events for a session", async () => {
  // Inject events directly onto the bus, then read them back.
  emit("sess-x", { type: "text_delta", text: "hello" });
  emit("sess-x", { type: "status", state: "idle" });
  const r = await fetch(`${base}/api/messages?token=${TOKEN}&sessionId=sess-x`);
  const body = (await r.json()) as { messages: Array<{ id: number; type: string }> };
  assert.equal(body.messages.length, 2);
  assert.equal(body.messages[0]?.type, "text_delta");
  assert.equal(body.messages[1]?.type, "status");
  // `after` cursor filters
  const r2 = await fetch(`${base}/api/messages?token=${TOKEN}&sessionId=sess-x&after=1`);
  const body2 = (await r2.json()) as { messages: Array<{ id: number }> };
  assert.equal(body2.messages.length, 1);
});

test("server shutdown closes active SSE clients", async () => {
  const isolated = await startServer({ port: 0, token: TOKEN, cwd: "/tmp", logRequests: false });
  const response = await fetch(`http://127.0.0.1:${isolated.port}/api/events?token=${TOKEN}&sessionId=shutdown`);
  assert.equal(response.status, 200);
  await Promise.race([
    isolated.close(),
    new Promise((_, reject) => setTimeout(() => reject(new Error("server close timed out with active SSE")), 1_000)),
  ]);
});

test("SSE streams emit()'d events (with replay)", async () => {
  emit("sess-sse", { type: "text_delta", text: "buffered" });
  const ctrl = new AbortController();
  const r = await fetch(`${base}/api/events?token=${TOKEN}&sessionId=sess-sse&needReplay=true`, {
    signal: ctrl.signal,
  });
  assert.equal(r.status, 200);
  const reader = r.body!.getReader();
  const dec = new TextDecoder();

  // Fire a live event shortly after connecting.
  setTimeout(() => emit("sess-sse", { type: "status", state: "busy" }), 50);

  let acc = "";
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    acc += dec.decode(value, { stream: true });
    if (acc.includes('"buffered"') && acc.includes('"busy"')) break;
  }
  ctrl.abort();
  assert.ok(acc.includes('"buffered"'), "replayed buffered event");
  assert.ok(acc.includes('"busy"'), "received live event");
});
