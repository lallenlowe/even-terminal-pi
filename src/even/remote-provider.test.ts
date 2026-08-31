import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { WebSocketServer, type WebSocket } from "ws";
import { getMessages } from "../server/bus.js";
import { startServer } from "../server/server.js";
import { safeRemoteBaseUrl } from "../remote/channel.js";

const TOKEN = "remote-secret";
const DEVICE = "even-relay-test";

class RemoteFixture {
  private server = createServer((request, response) => this.onRequest(request, response));
  private sockets = new Set<WebSocket>();
  private wss = new WebSocketServer({ noServer: true });
  readonly attachHeaders: Array<{ authorization?: string; device?: string }> = [];
  readonly cursors: number[] = [];
  readonly commands: Array<Record<string, unknown>> = [];
  baseUrl = "";
  connections = 0;
  steerRejected = false;

  async start(): Promise<void> {
    this.server.on("upgrade", (request, socket, head) => {
      const url = new URL(request.url ?? "/", "http://fixture");
      this.cursors.push(Number(url.searchParams.get("since") ?? 0));
      this.wss.handleUpgrade(request, socket, head, (client) => this.wss.emit("connection", client, request));
    });
    this.wss.on("connection", (socket) => {
      this.connections += 1;
      const connection = this.connections;
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
      if (connection === 1) {
        socket.send(JSON.stringify({
          version: 1,
          type: "snapshot",
          sequence: 2,
          mode: "writer",
          state: { isStreaming: false },
          messages: [
            ...Array.from({ length: 101 }, (_, index) => ({ role: "user", content: `old question ${index}` })),
            { role: "assistant", content: [{ type: "text", text: "\u001b]0;owned\u0007\u001b[31mold answer\u001b[0m" }] },
          ],
          approvals: [],
        }));
      } else {
        socket.send(JSON.stringify({ version: 1, type: "ready", sequence: 5, resumed: true, mode: "writer" }));
      }
      socket.on("message", (data) => {
        const command = JSON.parse(data.toString()) as Record<string, unknown>;
        this.commands.push(command);
        if (connection === 1 && command.action === "prompt") {
          socket.send(JSON.stringify({ version: 1, type: "event", sequence: 3, event: { type: "message_end", message: { role: "user", content: "new question" } } }));
          socket.send(JSON.stringify({ version: 1, type: "event", sequence: 4, event: { type: "message_update", assistantMessageEvent: { type: "text_start" } } }));
          socket.send(JSON.stringify({ version: 1, type: "event", sequence: 5, event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hello" } } }));
          socket.close();
          return;
        }
        if (command.action === "steer" && !this.steerRejected) {
          this.steerRejected = true;
          socket.send(JSON.stringify({
            version: 1,
            type: "ack",
            commandId: command.commandId,
            status: 409,
            response: { ok: false, error: "Another writer is active" },
          }));
          return;
        }
        socket.send(JSON.stringify({
          version: 1,
          type: "ack",
          commandId: command.commandId,
          status: 200,
          response: { ok: true },
        }));
      });
    });
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    const address = this.server.address();
    assert.ok(address && typeof address === "object");
    this.baseUrl = `http://127.0.0.1:${address.port}`;
  }

  event(sequence: number, event: Record<string, unknown>): void {
    for (const socket of this.sockets) {
      socket.send(JSON.stringify({ version: 1, type: "event", sequence, event }));
    }
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.close();
    this.wss.close();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private onRequest(request: IncomingMessage, response: ServerResponse): void {
    const url = new URL(request.url ?? "/", "http://fixture");
    if (request.method === "GET" && url.pathname === "/v1/sessions") {
      assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
      return json(response, { ok: true, sessions: [{ sessionId: "session-a", sandboxId: "sandbox-a", createdAt: "2026-01-01T00:00:00.000Z" }] });
    }
    if (request.method === "POST" && url.pathname === "/v1/sessions/session-a/attach-token") {
      this.attachHeaders.push({ authorization: request.headers.authorization, device: String(request.headers["x-remote-pi-device"] ?? "") });
      return json(response, { ok: true, ticket: `ticket-${this.attachHeaders.length}` });
    }
    json(response, { ok: false }, 404);
  }
}

function json(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function waitFor(check: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("remote URLs require secure credential transport and no query secrets", () => {
  assert.equal(safeRemoteBaseUrl("http://127.0.0.1:8787/"), "http://127.0.0.1:8787");
  assert.equal(safeRemoteBaseUrl("http://[::1]:8787/"), "http://[::1]:8787");
  assert.throws(() => safeRemoteBaseUrl("http://example.com"), /HTTPS/);
  assert.throws(() => safeRemoteBaseUrl("http://127.evil.example"), /HTTPS/);
  assert.throws(() => safeRemoteBaseUrl("http://127.localhost.example"), /HTTPS/);
  assert.throws(() => safeRemoteBaseUrl("https://example.com?token=secret"), /query/);
  assert.throws(() => safeRemoteBaseUrl("https://user:secret@example.com"), /credentials/);
});

test("remote provider resumes by cursor, resends stable command ids, and translates events", async () => {
  const fixture = new RemoteFixture();
  await fixture.start();
  const relay = await startServer({
    port: 0,
    token: "even-app-token",
    remoteUrl: fixture.baseUrl,
    remoteToken: TOKEN,
    remoteDeviceId: DEVICE,
    remoteReconnectDelayMs: 1,
    logRequests: false,
  });
  const provider = relay.provider;

  try {
    const appSessions = await fetch(`http://127.0.0.1:${relay.port}/api/sessions?token=even-app-token`);
    assert.equal(appSessions.status, 200, "Even REST surface should use the remote provider");
    const appStatus = await fetch(`http://127.0.0.1:${relay.port}/api/status?token=even-app-token&sessionId=session-a`);
    assert.equal(appStatus.status, 200, "listed remote sessions should remain selectable before attachment");
    const sessions = await provider.listSessions(10);
    assert.deepEqual(sessions.map((session) => session.id), ["session-a"]);

    const history = await provider.getHistory("session-a", 200);
    assert.equal(history.length, 100, "local projection should remain bounded");
    assert.deepEqual(history.at(-1), { role: "assistant", text: "old answer" }, "snapshot history must be sanitized");
    assert.deepEqual(fixture.attachHeaders[0], { authorization: `Bearer ${TOKEN}`, device: DEVICE });

    const commandsBeforeOversize = fixture.commands.length;
    await assert.rejects(provider.prompt("session-a", "😀".repeat(5_000)), /16384-byte protocol limit/);
    assert.equal(fixture.commands.length, commandsBeforeOversize, "oversized commands must fail before entering reconnect retry state");
    assert.equal(provider.getStatus("session-a")?.state, "idle", "a rejected prompt must restore idle state");

    await provider.prompt("session-a", "new question");
    await waitFor(() => fixture.connections === 2, "channel did not reconnect");
    assert.deepEqual(fixture.cursors, [0, 5]);
    const prompts = fixture.commands.filter((command) => command.action === "prompt");
    assert.equal(prompts.length, 2, "unacked command should be resent once after reconnect");
    assert.equal(prompts[0]?.commandId, prompts[1]?.commandId, "resend must preserve command id");

    const projectedBefore = getMessages("session-a", 0);
    const deltasBefore = projectedBefore.filter((message) => message.type === "text_delta" && message.text === "hello");
    assert.equal(deltasBefore.length, 1, "ack-loss reconnect must not render an event twice");
    assert.ok(
      projectedBefore.findIndex((message) => message.type === "user_prompt" && message.text === "new question") <
        projectedBefore.findIndex((message) => message.type === "text_delta" && message.text === "hello"),
      "canonical user message must render before assistant output when the command ack is lost",
    );

    const repeatedStart = fixture.commands.length;
    await Promise.all([
      provider.prompt("session-a", "same repeated input"),
      provider.prompt("session-a", "same repeated input"),
    ]);
    const repeated = fixture.commands.slice(repeatedStart);
    assert.deepEqual(repeated.map((command) => command.action), ["follow-up", "follow-up"], "busy input defaults to follow-up");
    assert.notEqual(repeated[0]?.commandId, repeated[1]?.commandId, "same-process intentional repeats must not share a command");
    await assert.rejects(provider.prompt("session-a", "/steer change course"), /409/);
    assert.equal(fixture.commands.some((command) => command.action === "takeover"), false, "stale writers must not take over implicitly");
    await provider.prompt("session-a", "/takeover");
    await provider.prompt("session-a", "/steer change course");
    assert.deepEqual(fixture.commands.slice(-2).map((command) => command.action), ["takeover", "steer"]);
    assert.equal(fixture.commands.at(-1)?.message, "change course");
    const interrupted = await fetch(`http://127.0.0.1:${relay.port}/api/interrupt?token=even-app-token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "session-a" }),
    });
    assert.equal(interrupted.status, 200);
    await waitFor(() => fixture.commands.some((command) => command.action === "abort"), "abort was not sent");

    fixture.event(6, { type: "message_update", assistantMessageEvent: { type: "thinking_start" } });
    fixture.event(7, { type: "message_update", assistantMessageEvent: { type: "thinking_end" } });
    fixture.event(8, { type: "tool_execution_start", toolCallId: "tool-1", toolName: "bash", args: { command: "pwd" } });
    fixture.event(9, { type: "tool_execution_end", toolCallId: "tool-1", toolName: "bash", result: { content: [{ type: "text", text: "\u001b]0;owned\u0007\u001b[31m/workspace\u001b[0m" }] } });
    fixture.event(10, { type: "extension_ui_request", id: "malformed", method: "select", title: 42, options: { nope: true } });
    fixture.event(11, { type: "extension_ui_request", id: "approval-1", method: "confirm", title: "Run command?", message: "pwd" });
    await waitFor(() => getMessages("session-a", 0).some((message) => message.type === "permission_request"), "approval was not translated");
    provider.respondPermission("session-a", "allow");
    await waitFor(() => fixture.commands.some((command) => command.action === "approval" && command.approvalId === "approval-1"), "approval response was not sent");
    const approvalIndex = fixture.commands.findIndex((command) => command.action === "approval" && command.approvalId === "approval-1");
    assert.equal(fixture.commands[approvalIndex - 1]?.action, "takeover", "approval responses must claim the writer lease first");

    fixture.event(12, { type: "extension_ui_request", id: "question-1", method: "select", title: "Pick one", options: ["A", "B"] });
    await waitFor(() => getMessages("session-a", 0).some((message) => message.type === "user_question"), "select question was not translated");
    provider.respondQuestion("session-a", JSON.stringify({ "Pick one": "B" }));
    await waitFor(() => fixture.commands.some((command) => command.action === "approval" && command.approvalId === "question-1" && command.value === "B"), "question response was not sent");

    fixture.event(13, { type: "extension_ui_request", id: "input-1", method: "editor", title: "Describe the fix" });
    await waitFor(() => fixture.commands.some((command) => command.action === "approval" && command.approvalId === "input-1"), "freeform request was not deferred");

    fixture.event(14, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x".repeat(5_001) } });
    fixture.event(15, { type: "agent_settled" });
    await waitFor(() => getMessages("session-a", 0).some((message) => message.type === "status" && message.state === "idle"), "settled state was not translated");

    const messages = getMessages("session-a", 0);
    assert.ok(messages.some((message) => message.type === "status" && message.state === "think_start"));
    assert.ok(messages.some((message) => message.type === "status" && message.state === "think_end"));
    assert.ok(messages.some((message) => message.type === "tool_start" && message.toolId === "tool-1"));
    assert.ok(messages.some((message) => message.type === "tool_end" && message.toolId === "tool-1"));
    assert.ok(messages.filter((message) => message.type === "text_delta").every((message) => message.text.length <= 2_000), "emitted deltas must be bounded");
    assert.equal(JSON.stringify(messages).includes("\u001b"), false, "remote controls must be stripped before Even rendering");
    assert.equal(JSON.stringify(messages).includes(TOKEN), false, "remote bearer token must never reach Even messages");
  } finally {
    await relay.close();
    await fixture.close();
  }
});

class RestartFixture {
  constructor(private readonly terminalStatus = 200) {}

  private server = createServer((request, response) => this.onRequest(request, response));
  private wss = new WebSocketServer({ noServer: true });
  readonly commands: Array<Record<string, unknown>> = [];
  readonly cursors: number[] = [];
  readonly devices: string[] = [];
  readonly executed = new Set<string>();
  baseUrl = "";

  async start(): Promise<void> {
    this.server.on("upgrade", (request, socket, head) => {
      const url = new URL(request.url ?? "/", "http://fixture");
      this.cursors.push(Number(url.searchParams.get("since") ?? 0));
      this.wss.handleUpgrade(request, socket, head, (client) => this.wss.emit("connection", client));
    });
    this.wss.on("connection", (socket) => {
      if (this.cursors.at(-1) === 0) {
        socket.send(JSON.stringify({
          version: 1,
          type: "snapshot",
          sequence: 2,
          mode: "writer",
          state: { isStreaming: false },
          messages: [{ role: "assistant", content: "restored history" }],
          approvals: [],
        }));
      } else {
        socket.send(JSON.stringify({ version: 1, type: "ready", sequence: 4, resumed: true, mode: "writer" }));
      }
      socket.on("message", (data) => {
        const command = JSON.parse(data.toString()) as Record<string, unknown>;
        this.commands.push(command);
        const commandId = String(command.commandId);
        const firstExecution = !this.executed.has(commandId);
        this.executed.add(commandId);
        if (this.commands.length === 1) {
          socket.send(JSON.stringify({ version: 1, type: "event", sequence: 3, event: { type: "message_end", message: { role: "user", content: "crash-safe prompt" } } }));
          socket.send(JSON.stringify({ version: 1, type: "event", sequence: 4, event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "partial" } } }));
          return; // accepted remotely, but the ack is lost with relay process 1
        }
        if (this.commands.length === 2) {
          assert.equal(firstExecution, false, "remote idempotency should not execute the restored command twice");
        }
        socket.send(JSON.stringify({
          version: 1,
          type: "ack",
          commandId,
          status: this.terminalStatus,
          response: this.terminalStatus >= 400 ? { ok: false, error: "terminal failure" } : { ok: true },
        }));
      });
    });
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    const address = this.server.address();
    assert.ok(address && typeof address === "object");
    this.baseUrl = `http://127.0.0.1:${address.port}`;
  }

  async close(): Promise<void> {
    this.wss.close();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private onRequest(request: IncomingMessage, response: ServerResponse): void {
    const url = new URL(request.url ?? "/", "http://fixture");
    if (request.method === "GET" && url.pathname === "/v1/sessions") {
      return json(response, { sessions: [{ sessionId: "session-restart", createdAt: "2026-01-01T00:00:00.000Z" }] });
    }
    if (request.method === "POST" && url.pathname === "/v1/sessions/session-restart/attach-token") {
      this.devices.push(String(request.headers["x-remote-pi-device"] ?? ""));
      return json(response, { ticket: "restart-ticket" });
    }
    json(response, { ok: false }, 404);
  }
}

test("persists cursor, projection, device, and command id across relay restart", async () => {
  const fixture = new RestartFixture();
  const directory = mkdtempSync(join(tmpdir(), "even-terminal-pi-remote-"));
  const statePath = join(directory, "relay-state.json");
  const options = {
    port: 0,
    token: "even-token",
    remoteToken: TOKEN,
    remoteStatePath: statePath,
    remoteReconnectDelayMs: 60_000,
    logRequests: false,
  } as const;
  await fixture.start();
  let first: Awaited<ReturnType<typeof startServer>> | undefined;
  let second: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    first = await startServer({ ...options, remoteUrl: fixture.baseUrl, remoteDeviceId: "durable-even-relay" });
    await first.provider.getHistory("session-restart", 10);
    const original = first.provider.prompt("session-restart", "crash-safe prompt");
    await waitFor(() => fixture.commands.length === 1, "first relay did not send the command");
    await waitFor(() => JSON.parse(readFileSync(statePath, "utf8")).sessions["session-restart"].sequence === 4, "cursor was not persisted");
    await first.close();
    first = undefined;
    await assert.rejects(original, /Connection closed/);

    const persisted = readFileSync(statePath, "utf8");
    assert.equal(persisted.includes(TOKEN), false, "bearer token must never be persisted");
    assert.equal(statSync(statePath).mode & 0o777, 0o600);
    const stored = JSON.parse(persisted);
    assert.equal(stored.deviceId, "durable-even-relay");
    assert.equal(stored.remoteUrl, fixture.baseUrl);
    assert.equal(stored.sessions["session-restart"].sequence, 4);
    assert.equal(stored.sessions["session-restart"].pending.length, 1);
    assert.ok(stored.sessions["session-restart"].history.some((item: { text: string }) => item.text === "partial"));
    await assert.rejects(
      startServer({ ...options, remoteUrl: fixture.baseUrl, remoteDeviceId: "different-device" }),
      /Cannot change remote relay device id while commands are pending/,
    );

    second = await startServer({ ...options, remoteUrl: fixture.baseUrl });
    const history = await second.provider.getHistory("session-restart", 10);
    assert.ok(history.some((item) => item.text === "restored history"));
    assert.ok(history.some((item) => item.text === "partial"), "bounded semantic projection must survive restart");
    await waitFor(() => fixture.commands.length === 2, "restored pending command was not resent");
    assert.equal(fixture.commands[0]?.commandId, fixture.commands[1]?.commandId, "restart resend must preserve command id");
    assert.deepEqual(fixture.cursors, [0, 4], "restored relay must resume from the durable cursor");
    assert.deepEqual(fixture.devices, ["durable-even-relay", "durable-even-relay"], "device identity must restore from state");
    await waitFor(
      () => JSON.parse(readFileSync(statePath, "utf8")).sessions["session-restart"].completed.length === 1,
      "successful orphan ack was not retained for the matching app retry",
    );

    await second.provider.prompt("session-restart", "crash-safe prompt");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(fixture.commands.length, 2, "matching Even retry must consume the orphan outcome, not enqueue again");
    assert.equal(fixture.executed.size, 1, "remote input must execute once");

    await second.provider.prompt("session-restart", "crash-safe prompt");
    await waitFor(() => fixture.commands.length === 3, "intentional repeated input was incorrectly deduplicated");
    assert.notEqual(fixture.commands[1]?.commandId, fixture.commands[2]?.commandId);
    assert.equal(fixture.executed.size, 2, "orphan completion must be consumed only once");
  } finally {
    await first?.close();
    await second?.close();
    await fixture.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("persists orphan terminal failure for one matching retry", async () => {
  const fixture = new RestartFixture(409);
  const directory = mkdtempSync(join(tmpdir(), "even-terminal-pi-failure-"));
  const statePath = join(directory, "relay-state.json");
  const options = {
    port: 0,
    token: "even-token",
    remoteToken: TOKEN,
    remoteStatePath: statePath,
    remoteReconnectDelayMs: 60_000,
    logRequests: false,
  } as const;
  await fixture.start();
  let first: Awaited<ReturnType<typeof startServer>> | undefined;
  let second: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    first = await startServer({ ...options, remoteUrl: fixture.baseUrl, remoteDeviceId: "failure-device" });
    await first.provider.getHistory("session-restart", 10);
    const original = first.provider.prompt("session-restart", "crash-safe prompt");
    await waitFor(() => fixture.commands.length === 1, "first relay did not send failure test command");
    await first.close();
    first = undefined;
    await assert.rejects(original, /Connection closed/);

    second = await startServer({ ...options, remoteUrl: fixture.baseUrl });
    await second.provider.getHistory("session-restart", 10);
    await waitFor(() => fixture.commands.length === 2, "failure command was not resent");
    await waitFor(
      () => JSON.parse(readFileSync(statePath, "utf8")).sessions["session-restart"].completed[0]?.status === 409,
      "orphan terminal failure was not persisted",
    );
    await assert.rejects(second.provider.prompt("session-restart", "crash-safe prompt"), /409/);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(fixture.commands.length, 2, "matching retry must consume terminal failure without a new command");
  } finally {
    await first?.close();
    await second?.close();
    await fixture.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("persistence failure rejects admission without leaving a ghost command", async () => {
  const fixture = new RestartFixture();
  const directory = mkdtempSync(join(tmpdir(), "even-terminal-pi-persist-"));
  const statePath = join(directory, "relay-state.json");
  await fixture.start();
  const relay = await startServer({
    port: 0,
    token: "even-token",
    remoteUrl: fixture.baseUrl,
    remoteToken: TOKEN,
    remoteDeviceId: "persist-device",
    remoteStatePath: statePath,
    remoteReconnectDelayMs: 60_000,
    logRequests: false,
  });
  let accepted: Promise<unknown> | undefined;
  const moved = `${directory}-moved`;
  try {
    await relay.provider.getHistory("session-restart", 10);
    renameSync(directory, moved);
    writeFileSync(directory, "not a directory");
    await assert.rejects(relay.provider.prompt("session-restart", "must not send"));
    assert.equal(fixture.commands.length, 0);
    unlinkSync(directory);
    renameSync(moved, directory);
    const stored = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(stored.sessions["session-restart"].pending.length, 0);

    accepted = relay.provider.prompt("session-restart", "accepted later");
    await waitFor(() => fixture.commands.length === 1, "later command was not sent");
    assert.equal(fixture.commands[0]?.message, "accepted later", "rejected ghost command was sent later");
  } finally {
    try { unlinkSync(directory); } catch {}
    try { renameSync(moved, directory); } catch {}
    await relay.close();
    await assert.rejects(accepted ?? Promise.reject(new Error("no accepted command")), /Connection closed/);
    await fixture.close();
    rmSync(directory, { recursive: true, force: true });
    rmSync(moved, { recursive: true, force: true });
  }
});

class SequenceFixture {
  private server = createServer((request, response) => this.onRequest(request, response));
  private wss = new WebSocketServer({ noServer: true });
  private sockets = new Set<WebSocket>();
  readonly cursors: number[] = [];
  readonly commands: Array<Record<string, unknown>> = [];
  baseUrl = "";

  async start(): Promise<void> {
    this.server.on("upgrade", (request, socket, head) => {
      const url = new URL(request.url ?? "/", "http://fixture");
      this.cursors.push(Number(url.searchParams.get("since") ?? 0));
      this.wss.handleUpgrade(request, socket, head, (client) => this.wss.emit("connection", client));
    });
    this.wss.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
      const recovered = this.cursors.length > 1;
      socket.send(JSON.stringify({
        version: 1,
        type: "snapshot",
        sequence: recovered ? 4 : 2,
        mode: "writer",
        state: { isStreaming: false },
        messages: [{ role: "assistant", content: recovered ? "recovered projection" : "base projection" }],
        approvals: recovered ? [{ id: "recovered-input", method: "editor", title: "Describe recovery" }] : [],
      }));
      socket.on("message", (data) => {
        const command = JSON.parse(data.toString()) as Record<string, unknown>;
        this.commands.push(command);
        socket.send(JSON.stringify({
          version: 1,
          type: "ack",
          commandId: command.commandId,
          status: 200,
          response: { ok: true },
        }));
      });
    });
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    const address = this.server.address();
    assert.ok(address && typeof address === "object");
    this.baseUrl = `http://127.0.0.1:${address.port}`;
  }

  gap(): void {
    for (const socket of this.sockets) {
      socket.send(JSON.stringify({
        version: 1,
        type: "event",
        sequence: 4,
        event: { type: "message_end", message: { role: "user", content: "must not project" } },
      }));
    }
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.close();
    this.wss.close();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private onRequest(request: IncomingMessage, response: ServerResponse): void {
    const url = new URL(request.url ?? "/", "http://fixture");
    if (request.method === "POST" && url.pathname === "/v1/sessions/sequence-session/attach-token") {
      return json(response, { ticket: "sequence-ticket" });
    }
    json(response, { ok: false }, 404);
  }
}

test("sequence gaps reconnect from a snapshot without mutating projection", async () => {
  const fixture = new SequenceFixture();
  const directory = mkdtempSync(join(tmpdir(), "even-terminal-pi-sequence-"));
  const statePath = join(directory, "relay-state.json");
  await fixture.start();
  const relay = await startServer({
    port: 0,
    token: "even-token",
    remoteUrl: fixture.baseUrl,
    remoteToken: TOKEN,
    remoteDeviceId: "sequence-device",
    remoteStatePath: statePath,
    remoteReconnectDelayMs: 1,
    logRequests: false,
  });
  try {
    assert.deepEqual(await relay.provider.getHistory("sequence-session", 10), [{ role: "assistant", text: "base projection" }]);
    fixture.gap();
    await waitFor(() => fixture.cursors.length === 2, "gap did not force snapshot reconnect");
    await waitFor(() => {
      const session = JSON.parse(readFileSync(statePath, "utf8")).sessions["sequence-session"];
      return session.sequence === 4 && session.history[0]?.text === "recovered projection";
    }, "projection was not recovered");
    const history = await relay.provider.getHistory("sequence-session", 10);
    assert.deepEqual(history, [{ role: "assistant", text: "recovered projection" }]);
    assert.deepEqual(fixture.cursors, [0, 0]);
    assert.equal(JSON.parse(readFileSync(statePath, "utf8")).sessions["sequence-session"].sequence, 4);
    await waitFor(() => fixture.commands.some((command) => command.action === "approval"), "recovery freeform approval was not deferred");
    assert.deepEqual(fixture.commands.slice(-2).map((command) => command.action), ["takeover", "approval"]);
    assert.equal(fixture.commands.at(-1)?.approvalId, "recovered-input");
  } finally {
    await relay.close();
    await fixture.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

class AckPersistenceFixture {
  private server = createServer((request, response) => this.onRequest(request, response));
  private wss = new WebSocketServer({ noServer: true });
  private sockets = new Set<WebSocket>();
  readonly commands: Array<Record<string, unknown>> = [];
  readonly cursors: number[] = [];
  closeCount = 0;
  baseUrl = "";

  async start(): Promise<void> {
    this.server.on("upgrade", (request, socket, head) => {
      const url = new URL(request.url ?? "/", "http://fixture");
      this.cursors.push(Number(url.searchParams.get("since") ?? 0));
      this.wss.handleUpgrade(request, socket, head, (client) => this.wss.emit("connection", client));
    });
    this.wss.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => {
        this.sockets.delete(socket);
        this.closeCount += 1;
      });
      if (this.cursors.at(-1) === 0) {
        socket.send(JSON.stringify({
          version: 1,
          type: "snapshot",
          sequence: 1,
          mode: "writer",
          state: { isStreaming: false },
          messages: [],
          approvals: [],
        }));
      } else {
        socket.send(JSON.stringify({ version: 1, type: "ready", sequence: 1, resumed: true, mode: "writer" }));
      }
      socket.on("message", (data) => {
        const command = JSON.parse(data.toString()) as Record<string, unknown>;
        this.commands.push(command);
        if (this.commands.length > 1) this.ack(command);
      });
    });
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    const address = this.server.address();
    assert.ok(address && typeof address === "object");
    this.baseUrl = `http://127.0.0.1:${address.port}`;
  }

  ackFirst(): void {
    const command = this.commands[0];
    assert.ok(command);
    for (const socket of this.sockets) this.ack(command, socket);
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.close();
    this.wss.close();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private ack(command: Record<string, unknown>, target?: WebSocket): void {
    const encoded = JSON.stringify({
      version: 1,
      type: "ack",
      commandId: command.commandId,
      status: 200,
      response: { ok: true },
    });
    if (target) target.send(encoded);
    else for (const socket of this.sockets) socket.send(encoded);
  }

  private onRequest(request: IncomingMessage, response: ServerResponse): void {
    const url = new URL(request.url ?? "/", "http://fixture");
    if (request.method === "POST" && url.pathname === "/v1/sessions/ack-session/attach-token") {
      return json(response, { ticket: "ack-ticket" });
    }
    json(response, { ok: false }, 404);
  }
}

test("ack persistence failure forces snapshot recovery before pending resend", async () => {
  const fixture = new AckPersistenceFixture();
  const directory = mkdtempSync(join(tmpdir(), "even-terminal-pi-ack-persist-"));
  const moved = `${directory}-moved`;
  const statePath = join(directory, "relay-state.json");
  await fixture.start();
  const relay = await startServer({
    port: 0,
    token: "even-token",
    remoteUrl: fixture.baseUrl,
    remoteToken: TOKEN,
    remoteDeviceId: "ack-device",
    remoteStatePath: statePath,
    remoteReconnectDelayMs: 50,
    logRequests: false,
  });
  try {
    await relay.provider.getHistory("ack-session", 10);
    const prompt = relay.provider.prompt("ack-session", "persist this ack");
    await waitFor(() => fixture.commands.length === 1, "initial ack test command was not sent");
    renameSync(directory, moved);
    writeFileSync(directory, "not a directory");
    fixture.ackFirst();
    await waitFor(() => fixture.closeCount === 1, "ack persistence failure did not reconnect");
    unlinkSync(directory);
    renameSync(moved, directory);
    await Promise.race([
      prompt,
      new Promise((_, reject) => setTimeout(() => reject(new Error("pending command hung after ack persistence failure")), 3_000)),
    ]);
    assert.deepEqual(fixture.cursors, [0, 0], "ack persistence failure must force a snapshot, not wait forever on ready");
    assert.equal(fixture.commands.length, 2);
    assert.equal(fixture.commands[0]?.commandId, fixture.commands[1]?.commandId);
  } finally {
    try { unlinkSync(directory); } catch {}
    try { renameSync(moved, directory); } catch {}
    await relay.close();
    await fixture.close();
    rmSync(directory, { recursive: true, force: true });
    rmSync(moved, { recursive: true, force: true });
  }
});
