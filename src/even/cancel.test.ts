import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PiSession,
  parseCancelCommand,
  KEEP_OPTION_LABEL,
  CANCEL_PENDING_LABEL,
} from "./session.js";
import type { EvenMessage } from "./events.js";
import type { ExtensionUiRequest, QueueUpdateEvent } from "../rpc/types.js";

// Cancel-a-pending-chat contract (founder report: an accidental send on the
// glasses could not be cancelled). Ground truth from pi docs/rpc-commands.md:
//   "abort continues queued messages when they remain in the session."
//   "To implement interactive Esc behavior, send clear_queue before abort."
// So: interrupt = clear_queue BEFORE abort; cancelPending = clear_queue only.

type LogEntry = { kind: "send" | "fire" | "ui"; msg: Record<string, unknown> };

interface FakeClient {
  log: LogEntry[];
  responses: Array<Record<string, unknown>>;
  /** What pi would report as dropped by clear_queue. */
  queue: { steering?: string[]; followUp?: string[] };
  /** When set, send(clear_queue) rejects with this message. */
  clearQueueError?: string;
  respondUi(r: Record<string, unknown>): void;
  fire(cmd: Record<string, unknown>): void;
  send(cmd: Record<string, unknown>): Promise<Record<string, unknown>>;
}

function makeSession(opts: { queueAffordance?: "question" | "notification" } = {}): {
  session: PiSession;
  msgs: EvenMessage[];
  client: FakeClient;
} {
  const msgs: EvenMessage[] = [];
  const session = new PiSession((_id, msg) => msgs.push(msg), { bin: "pi", ...opts });
  const client: FakeClient = {
    log: [],
    responses: [],
    queue: {},
    respondUi(r) {
      this.responses.push(r);
      this.log.push({ kind: "ui", msg: r });
    },
    fire(cmd) {
      this.log.push({ kind: "fire", msg: cmd });
    },
    async send(cmd) {
      this.log.push({ kind: "send", msg: cmd });
      if (cmd.type === "clear_queue") {
        if (this.clearQueueError) throw new Error(this.clearQueueError);
        return { type: "response", command: "clear_queue", success: true, data: this.queue };
      }
      return { type: "response", command: String(cmd.type), success: true };
    },
  };
  (session as unknown as { client: FakeClient }).client = client;
  (session as unknown as { sessionId: string }).sessionId = "sess-1";
  return { session, msgs, client };
}

function indexOfCmd(client: FakeClient, type: string): number {
  return client.log.findIndex((e) => e.kind !== "ui" && e.msg.type === type);
}

function setBusy(session: PiSession): void {
  (session as unknown as { _busy: boolean })._busy = true;
}

function queueUpdate(session: PiSession, steering: string[], followUp: string[] = []): void {
  const onEvent = (session as unknown as { onEvent(e: QueueUpdateEvent): void }).onEvent.bind(session);
  onEvent({ type: "queue_update", steering, followUp });
}

function uiReq(partial: Partial<ExtensionUiRequest> & { method: ExtensionUiRequest["method"] }): ExtensionUiRequest {
  return { type: "extension_ui_request", id: "req-1", ...partial } as ExtensionUiRequest;
}

// ── Phase 1: interrupt must clear the queue BEFORE abort ────────────────────

test("interrupt sends clear_queue before abort (bare abort leaves queued steers alive)", async () => {
  const { session, client } = makeSession();
  client.queue = { steering: ["oops accidental send"], followUp: [] };
  setBusy(session);

  await session.interrupt();

  const cq = indexOfCmd(client, "clear_queue");
  const ab = indexOfCmd(client, "abort");
  assert.ok(cq >= 0, "clear_queue was sent");
  assert.ok(ab >= 0, "abort was sent");
  assert.ok(cq < ab, "clear_queue precedes abort (pi's documented Esc recipe)");
});

test("interrupt surfaces the dropped queued text on the glasses", async () => {
  const { session, msgs, client } = makeSession();
  client.queue = { steering: ["oops accidental send"], followUp: ["and a follow-up"] };

  await session.interrupt();

  const shown = msgs
    .filter((m) => m.type === "text_delta" || m.type === "notification")
    .map((m) => (m.type === "text_delta" ? m.text : m.message))
    .join("\n");
  assert.match(shown, /oops accidental send/, "dropped steering text is visible");
  assert.match(shown, /and a follow-up/, "dropped follow-up text is visible");
  assert.match(shown, /cancel/i, "confirmation says cancelled");
});

test("interrupt with an empty queue still aborts and confirms", async () => {
  const { session, msgs, client } = makeSession();
  client.queue = { steering: [], followUp: [] };

  await session.interrupt();

  assert.ok(indexOfCmd(client, "abort") >= 0, "abort still fired");
  assert.ok(
    msgs.some((m) => m.type === "text_delta" && /cancel/i.test(m.text)),
    "a cancellation confirmation is shown",
  );
});

test("interrupt still dismisses pending pi dialogs first (regression)", async () => {
  const { session, client } = makeSession();
  const onUi = (session as unknown as { onUiRequest(r: ExtensionUiRequest): void }).onUiRequest.bind(session);
  onUi(uiReq({ method: "select", title: "Pick one", options: ["A", "B"] }));

  await session.interrupt();

  const cancel = client.responses.find((r) => r.cancelled === true);
  assert.ok(cancel, "dialog dismissed with cancelled:true");
  assert.equal(session.awaitingQuestion, false);
  // dialog dismissal happens before the queue/abort commands
  const uiIdx = client.log.findIndex((e) => e.kind === "ui");
  assert.ok(uiIdx >= 0 && uiIdx < indexOfCmd(client, "clear_queue"));
});

test("clear_queue failure is surfaced but abort still fires (concrete recovery)", async () => {
  const { session, msgs, client } = makeSession();
  client.clearQueueError = "pi process not running";

  await session.interrupt();

  assert.ok(indexOfCmd(client, "abort") >= 0, "abort fired despite clear_queue failure");
  assert.ok(msgs.some((m) => m.type === "error"), "failure surfaced, not swallowed");
});

// ── Phase 2: one-word cancel from the chat ──────────────────────────────────

test("parseCancelCommand recognizes slash and spoken cancel forms", () => {
  for (const t of [
    "/cancel", "/stop", "/Cancel", "cancel", "Stop.", "cancel that", "stop that",
    "cancel it", "never mind", "nevermind", "Cancel that.", "cancel please",
    "cancel my last message", "cancel the last message", "cancel last message",
    "cancel pending", "stop the reply", "cancel the queue",
  ]) {
    assert.equal(parseCancelCommand(t), true, `should cancel: ${JSON.stringify(t)}`);
  }
});

test("parseCancelCommand does NOT hijack normal prompts", () => {
  for (const t of [
    "cancel my subscription",
    "what does cancel do?",
    "how do I cancel a pending chat?",
    "stop the world from ending",
    "explain never mind meaning",
    "cancelorder",
    "stopwatch",
    "write a function that cancels a timer",
    "",
  ]) {
    assert.equal(parseCancelCommand(t), false, `should pass through: ${JSON.stringify(t)}`);
  }
});

test("run('cancel') intercepts: no prompt reaches pi, confirmation shown", async () => {
  const { session, msgs, client } = makeSession();

  await session.run("cancel");

  assert.equal(indexOfCmd(client, "prompt"), -1, "no prompt command sent to pi");
  assert.ok(indexOfCmd(client, "clear_queue") >= 0, "cancel path clears the queue");
  assert.ok(
    msgs.some((m) => m.type === "text_delta" && /cancel/i.test(m.text)),
    "confirmation shown on the glasses",
  );
  assert.equal(session.busy, false, "not left busy");
});

test("steer('cancel') while busy interrupts instead of queueing another steer", async () => {
  const { session, client } = makeSession();
  setBusy(session);

  await session.steer("cancel that");

  assert.equal(indexOfCmd(client, "prompt"), -1, "no steering prompt queued");
  const cq = indexOfCmd(client, "clear_queue");
  const ab = indexOfCmd(client, "abort");
  assert.ok(cq >= 0 && ab >= 0 && cq < ab, "full interrupt ran");
});

test("answering a pending pi question with spoken 'cancel' dismisses it", async () => {
  const { session, client } = makeSession();
  const onUi = (session as unknown as { onUiRequest(r: ExtensionUiRequest): void }).onUiRequest.bind(session);
  onUi(uiReq({ method: "select", title: "Pick one", options: ["A", "B"] }));

  await session.respondQuestion("cancel");

  const cancel = client.responses.find((r) => r.cancelled === true);
  assert.ok(cancel, "dialog dismissed with cancelled:true");
  assert.equal(session.awaitingQuestion, false);
});

test("normal steer still queues a steering prompt (regression)", async () => {
  const { session, client } = makeSession();
  setBusy(session);

  await session.steer("also check the tests");

  const p = client.log.find((e) => e.kind !== "ui" && e.msg.type === "prompt");
  assert.ok(p, "prompt sent");
  assert.equal(p!.msg.streamingBehavior, "steer");
  assert.equal(indexOfCmd(client, "abort"), -1, "no abort for a normal steer");
});

// ── Phase 3: cancel a queued item WITHOUT killing the running turn ──────────

test("cancelPending clears the queue but does NOT abort the running turn", async () => {
  const { session, msgs, client } = makeSession();
  client.queue = { steering: ["accidental steer"] };
  setBusy(session);

  await session.cancelPending();

  assert.ok(indexOfCmd(client, "clear_queue") >= 0, "queue cleared");
  assert.equal(indexOfCmd(client, "abort"), -1, "running turn untouched");
  const shown = msgs.filter((m) => m.type === "text_delta").map((m) => (m as { text: string }).text).join("");
  assert.match(shown, /accidental steer/, "dropped text surfaced");
  assert.equal(session.busy, true, "still busy — the legit reply keeps going");
});

test("queue_update with a queued steer surfaces a tappable Keep/Cancel question", () => {
  const { session, msgs } = makeSession();
  setBusy(session);

  queueUpdate(session, ["accidental steer"]);

  const q = msgs.find((m) => m.type === "user_question");
  assert.ok(q && q.type === "user_question", "a tappable question was emitted");
  const labels = q.questions[0]!.options.map((o) => o.label);
  assert.ok(labels.includes(KEEP_OPTION_LABEL), "has Keep");
  assert.ok(labels.includes(CANCEL_PENDING_LABEL), "has Cancel pending");
  assert.match(q.questions[0]!.question, /accidental steer/, "shows the pending text");
  // The synthetic question must NOT make pi await an answer.
  assert.equal(session.awaitingQuestion, false);
  assert.equal(session.status, "busy");
});

test("tapping Cancel pending drops the queue without aborting", async () => {
  const { session, msgs, client } = makeSession();
  client.queue = { steering: ["accidental steer"] };
  setBusy(session);
  queueUpdate(session, ["accidental steer"]);

  await session.respondQuestion(CANCEL_PENDING_LABEL);

  assert.ok(indexOfCmd(client, "clear_queue") >= 0, "queue cleared");
  assert.equal(indexOfCmd(client, "abort"), -1, "no abort");
  assert.ok(msgs.some((m) => m.type === "question_answer"), "app dialog dismissed");
  assert.equal(session.busy, true);
});

test("tapping Keep dismisses the question and leaves the queue alone", async () => {
  const { session, msgs, client } = makeSession();
  setBusy(session);
  queueUpdate(session, ["intentional steer"]);

  await session.respondQuestion(KEEP_OPTION_LABEL);

  assert.equal(indexOfCmd(client, "clear_queue"), -1, "queue untouched");
  assert.equal(indexOfCmd(client, "abort"), -1);
  assert.ok(msgs.some((m) => m.type === "question_answer"), "app dialog dismissed");
});

test("queue draining to empty auto-dismisses the pending question", () => {
  const { session, msgs } = makeSession();
  setBusy(session);
  queueUpdate(session, ["accidental steer"]);

  queueUpdate(session, []); // pi consumed the steer

  const answers = msgs.filter((m) => m.type === "question_answer");
  assert.equal(answers.length, 1, "stale dialog auto-dismissed");
  // A later re-queue surfaces a fresh question.
  queueUpdate(session, ["another one"]);
  assert.equal(msgs.filter((m) => m.type === "user_question").length, 2);
});

test("repeated non-empty queue_update does not spam duplicate questions", () => {
  const { session, msgs } = makeSession();
  setBusy(session);
  queueUpdate(session, ["a"]);
  queueUpdate(session, ["a", "b"]);
  assert.equal(msgs.filter((m) => m.type === "user_question").length, 1);
});

test("interrupt dismisses the synthetic queue question too", async () => {
  const { session, msgs } = makeSession();
  setBusy(session);
  queueUpdate(session, ["accidental steer"]);

  await session.interrupt();

  assert.ok(msgs.some((m) => m.type === "question_answer"), "synthetic dialog dismissed");
});

test("notification affordance: queue_update emits a notification, not a question", () => {
  const { session, msgs } = makeSession({ queueAffordance: "notification" });
  setBusy(session);

  queueUpdate(session, ["accidental steer"]);

  assert.equal(msgs.find((m) => m.type === "user_question"), undefined, "no question in notification mode");
  const n = msgs.find((m) => m.type === "notification");
  assert.ok(n && n.type === "notification");
  assert.match(n.message, /accidental steer/);
  assert.match(n.message, /cancel/i, "tells the user how to cancel");
});

test("a real pi question takes precedence over the synthetic queue question", async () => {
  const { session, client } = makeSession();
  setBusy(session);
  queueUpdate(session, ["queued steer"]);
  const onUi = (session as unknown as { onUiRequest(r: ExtensionUiRequest): void }).onUiRequest.bind(session);
  onUi(uiReq({ method: "select", title: "Real question", options: ["X", "Y"] }));

  await session.respondQuestion("X");

  assert.equal(client.responses[0]?.value, "X", "answered pi's dialog, not the synthetic one");
  assert.equal(indexOfCmd(client, "clear_queue"), -1, "queue untouched");
});
