import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RemotePiChannel } from "./channel.js";
import {
  MAX_DURABLE_COMMANDS,
  RemoteStateStore,
  validateRemoteCommand,
  type StoredRemoteCommand,
} from "./state.js";

function command(index: number): StoredRemoteCommand {
  return { commandId: `command-${index}`, action: "prompt", input: { message: `message-${index}` } };
}

function channel(pending: StoredRemoteCommand[] = [], sequence = 0) {
  return { sequence, mode: "writer" as const, pending, completed: [] };
}

function temporaryState(): { directory: string; path: string } {
  const directory = mkdtempSync(join(tmpdir(), "even-remote-state-"));
  return { directory, path: join(directory, "state.json") };
}

test("durable capacity refuses work without dropping pending commands", () => {
  const { directory, path } = temporaryState();
  const store = new RemoteStateStore(path, "capacity-device", "https://remote.example");
  try {
    const pending = Array.from({ length: MAX_DURABLE_COMMANDS }, (_, index) => command(index));
    store.updateChannel("session-0", channel(pending));
    assert.throws(() => store.updateChannel("session-0", channel([...pending, command(999)])), /capacity/);
    assert.equal(store.session("session-0")?.pending.length, MAX_DURABLE_COMMANDS);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).sessions["session-0"].pending.length, MAX_DURABLE_COMMANDS);

    for (let index = 1; index < 20; index += 1) store.updateChannel(`session-${index}`, channel([command(1_000 + index)]));
    assert.throws(() => store.updateChannel("session-20", channel()), /session capacity/);
    assert.equal(store.sessionIds().length, 20);
    assert.ok(store.session("session-0")?.pending.length === MAX_DURABLE_COMMANDS);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("channel refuses admission at durable command capacity", async () => {
  const pending = Array.from({ length: MAX_DURABLE_COMMANDS }, (_, index) => command(index));
  const channelInstance = new RemotePiChannel({
    baseUrl: "http://127.0.0.1:1",
    token: "test",
    sessionId: "capacity-session",
    deviceId: "capacity-device",
    initialState: { sequence: 0, mode: "writer", pending, completed: [] },
    onSnapshot() {},
    onEvent() {},
  });
  channelInstance.ready.catch(() => {});
  try {
    await assert.rejects(channelInstance.send("prompt", { message: "overflow" }), /capacity/);
  } finally {
    channelInstance.close();
  }
});

test("failed flush leaves in-memory and on-disk state unchanged", () => {
  const { directory, path } = temporaryState();
  const store = new RemoteStateStore(path, "transaction-device", "https://remote.example");
  const moved = `${directory}-moved`;
  try {
    store.updateChannel("session-a", channel([], 1));
    renameSync(directory, moved);
    writeFileSync(directory, "not a directory");
    assert.throws(() => store.updateChannel("session-a", channel([command(1)], 2)));
    assert.equal(store.session("session-a")?.sequence, 1);
    assert.equal(store.session("session-a")?.pending.length, 0);
    assert.equal(JSON.parse(readFileSync(join(moved, "state.json"), "utf8")).sessions["session-a"].sequence, 1);
  } finally {
    try { unlinkSync(directory); } catch {}
    try { renameSync(moved, directory); } catch {}
    store.close();
    rmSync(directory, { recursive: true, force: true });
    rmSync(moved, { recursive: true, force: true });
  }
});

test("state lock excludes concurrent writers, releases, and recovers stale pid", () => {
  const { directory, path } = temporaryState();
  const first = new RemoteStateStore(path, "lock-device", "https://remote.example");
  try {
    assert.throws(() => new RemoteStateStore(path, undefined, "https://remote.example"), /locked by process/);
    first.close();
    const second = new RemoteStateStore(path, undefined, "https://remote.example");
    second.close();
    writeFileSync(`${path}.lock`, "99999999", { mode: 0o600 });
    const recovered = new RemoteStateStore(path, undefined, "https://remote.example");
    recovered.close();
  } finally {
    first.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("simultaneous stale-lock claimants produce one owner", async () => {
  const { directory, path } = temporaryState();
  writeFileSync(`${path}.lock`, "99999999", { mode: 0o600 });
  const moduleUrl = new URL("./state.js", import.meta.url).href;
  const script = `
    import { RemoteStateStore } from ${JSON.stringify(moduleUrl)};
    console.log("ready");
    await new Promise((resolve) => process.stdin.once("data", resolve));
    try {
      const store = new RemoteStateStore(${JSON.stringify(path)}, undefined, "https://remote.example");
      console.log("acquired");
      await new Promise((resolve) => setTimeout(resolve, 300));
      store.close();
    } catch (error) {
      console.log("blocked:" + error.message);
    }
  `;
  const launch = () => {
    const child = spawn(process.execPath, ["--input-type=module", "--eval", script]);
    let output = "";
    let readyResolve!: () => void;
    const ready = new Promise<void>((resolve) => (readyResolve = resolve));
    const done = new Promise<string>((resolve, reject) => {
      child.stdout.on("data", (chunk) => {
        output += chunk;
        if (output.includes("ready")) readyResolve();
      });
      child.stderr.on("data", (chunk) => (output += chunk));
      child.on("error", reject);
      child.on("close", () => resolve(output));
    });
    return { child, ready, done };
  };
  try {
    const first = launch();
    const second = launch();
    await Promise.all([first.ready, second.ready]);
    first.child.stdin.end("go");
    second.child.stdin.end("go");
    const results = await Promise.all([first.done, second.done]);
    assert.equal(results.filter((result) => result.includes("acquired")).length, 1, results.join("\n"));
    assert.equal(results.filter((result) => result.includes("blocked:")).length, 1, results.join("\n"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("reserved prototype session ids are rejected and session snapshots cannot alias state", () => {
  const { directory, path } = temporaryState();
  const store = new RemoteStateStore(path, "prototype-device", "https://remote.example");
  try {
    for (const id of ["__proto__", "constructor", "toString"]) {
      assert.throws(() => store.session(id), /Invalid remote session id/);
      assert.throws(() => store.updateChannel(id, channel()), /Invalid remote session id/);
    }
    store.updateProjection("safe-session", { status: "busy", history: [{ role: "assistant", text: "committed" }] }, true);
    const copy = store.session("safe-session")!;
    copy.history![0]!.text = "mutated alias";
    store.updateChannel("other-session", channel([], 3));
    assert.equal(store.session("safe-session")?.history?.[0]?.text, "committed");
    assert.equal(JSON.parse(readFileSync(path, "utf8")).sessions["safe-session"].history[0].text, "committed");
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("late channel callbacks cannot write after close releases the lock", () => {
  const { directory, path } = temporaryState();
  const first = new RemoteStateStore(path, "late-device", "https://remote.example");
  const pending = [command(1)];
  const channelInstance = new RemotePiChannel({
    baseUrl: "http://127.0.0.1:1",
    token: "test",
    sessionId: "late-session",
    deviceId: "late-device",
    initialState: { sequence: 0, mode: "writer", pending, completed: [] },
    onStateChange: (state) => first.updateChannel("late-session", state),
    onSnapshot() {},
    onEvent() {},
  });
  channelInstance.ready.catch(() => {});
  channelInstance.close();
  first.close();
  const second = new RemoteStateStore(path, undefined, "https://remote.example");
  try {
    second.updateChannel("late-session", channel([], 9));
    const invoke = channelInstance as unknown as { onMessage(raw: string): void };
    invoke.onMessage(JSON.stringify({ version: 1, type: "event", sequence: 1, event: { type: "agent_start" } }));
    invoke.onMessage(JSON.stringify({ version: 1, type: "ack", commandId: "command-1", status: 200, response: { ok: true } }));
    assert.equal(JSON.parse(readFileSync(path, "utf8")).sessions["late-session"].sequence, 9);
    assert.equal(second.session("late-session")?.pending.length, 0);
  } finally {
    second.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("existing corrupt, unknown, oversized, and insecure state fails closed", () => {
  for (const contents of [
    "{",
    JSON.stringify({ version: 2, deviceId: "device", sessions: {} }),
    '{"version":1,"deviceId":"device","sessions":{"__proto__":{"sequence":0,"mode":"writer","pending":[],"completed":[]}}}',
  ]) {
    const { directory, path } = temporaryState();
    writeFileSync(path, contents, { mode: 0o600 });
    assert.throws(() => new RemoteStateStore(path, undefined, "https://remote.example"), /corrupt|Unsupported|invalid session/);
    assert.equal(readFileSync(path, "utf8"), contents, "invalid state must not be overwritten");
    rmSync(directory, { recursive: true, force: true });
  }

  const large = temporaryState();
  writeFileSync(large.path, Buffer.alloc(20 * 1024 * 1024 + 1), { mode: 0o600 });
  assert.throws(() => new RemoteStateStore(large.path), /too large/);
  rmSync(large.directory, { recursive: true, force: true });

  const insecure = temporaryState();
  chmodSync(insecure.directory, 0o755);
  assert.throws(() => new RemoteStateStore(insecure.path), /must not be group\/world accessible/);
  chmodSync(insecure.directory, 0o700);
  rmSync(insecure.directory, { recursive: true, force: true });
});

test("duplicate persisted pending command ids fail closed", () => {
  const { directory, path } = temporaryState();
  const store = new RemoteStateStore(path, "duplicate-device", "https://remote.example");
  store.updateChannel("session-a", channel([command(1)]));
  store.close();
  const persisted = JSON.parse(readFileSync(path, "utf8"));
  persisted.sessions["session-a"].pending.push(structuredClone(persisted.sessions["session-a"].pending[0]));
  writeFileSync(path, JSON.stringify(persisted), { mode: 0o600 });
  assert.throws(() => new RemoteStateStore(path, undefined, "https://remote.example"), /duplicate/);
  rmSync(directory, { recursive: true, force: true });
});

test("remote commands reject invalid actions, shapes, and reserved envelope overrides", () => {
  assert.throws(() => validateRemoteCommand("unknown", {}), /action/);
  assert.throws(() => validateRemoteCommand("prompt", [] as unknown as Record<string, unknown>), /input/);
  assert.throws(() => validateRemoteCommand("prompt", { message: "ok", commandId: "override" }), /reserved/);
  assert.throws(() => validateRemoteCommand("abort", { action: "prompt" }), /reserved/);
  assert.doesNotThrow(() => validateRemoteCommand("prompt", { message: "ok" }));
});
