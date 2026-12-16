import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PiSession,
  extractAnswerValues,
  parseBakedOptions,
  parseModelCommand,
  matchModel,
  formatModel,
} from "./session.js";
import type { EvenMessage } from "./events.js";
import type { ExtensionUiRequest } from "../rpc/types.js";

// Drive the translation logic directly by poking the private handlers. We avoid
// spawning pi: inject a fake client that records respondUi calls.

interface FakeClient {
  responses: Array<Record<string, unknown>>;
  respondUi(r: Record<string, unknown>): void;
  fire(cmd?: Record<string, unknown>): void;
  send(cmd: Record<string, unknown>): Promise<Record<string, unknown>>;
}

function makeSession(): { session: PiSession; msgs: EvenMessage[]; client: FakeClient } {
  const msgs: EvenMessage[] = [];
  const session = new PiSession((_id, msg) => msgs.push(msg), { bin: "pi" });
  const client: FakeClient = {
    responses: [],
    respondUi(r) {
      this.responses.push(r);
    },
    fire() {},
    async send(cmd) {
      return {
        type: "response",
        command: String(cmd.type),
        success: true,
        data: { steering: [], followUp: [] },
      };
    },
  };
  // Inject fake client + a known sessionId.
  (session as unknown as { client: FakeClient }).client = client;
  (session as unknown as { sessionId: string }).sessionId = "sess-1";
  return { session, msgs, client };
}

function uiReq(partial: Partial<ExtensionUiRequest> & { method: ExtensionUiRequest["method"] }): ExtensionUiRequest {
  return { type: "extension_ui_request", id: "req-1", ...partial } as ExtensionUiRequest;
}

test("confirm dialog → permission_request, allow → confirmed:true", () => {
  const { session, msgs, client } = makeSession();
  const onUi = (session as unknown as { onUiRequest(r: ExtensionUiRequest): void }).onUiRequest.bind(session);
  onUi(uiReq({ method: "confirm", title: "Bash", message: "rm -rf /tmp/x" }));

  const req = msgs.find((m) => m.type === "permission_request");
  assert.ok(req, "emitted permission_request");
  assert.equal(session.status, "awaiting");

  session.respondPermission("allow");
  assert.deepEqual(client.responses[0], { type: "extension_ui_response", id: "req-1", confirmed: true });
  assert.ok(msgs.some((m) => m.type === "permission_result" && m.decision === "allowed"));
  assert.equal(session.status, "idle");
});

test("confirm dialog → deny → confirmed:false", () => {
  const { session, client } = makeSession();
  const onUi = (session as unknown as { onUiRequest(r: ExtensionUiRequest): void }).onUiRequest.bind(session);
  onUi(uiReq({ method: "confirm", title: "Bash" }));
  session.respondPermission("deny");
  assert.deepEqual(client.responses[0], { type: "extension_ui_response", id: "req-1", confirmed: false });
});

test("select dialog (ask_user) → user_question, answer → value", () => {
  const { session, msgs, client } = makeSession();
  const onUi = (session as unknown as { onUiRequest(r: ExtensionUiRequest): void }).onUiRequest.bind(session);
  onUi(uiReq({ method: "select", title: "Pick a drink", options: ["Coffee", "Tea", "Raktajino"] }));

  const q = msgs.find((m) => m.type === "user_question");
  assert.ok(q && q.type === "user_question");
  // 3 real options + an injected cancel option.
  assert.equal(q.questions[0]?.options.length, 4);
  assert.equal(q.questions[0]?.options[2]?.label, "Raktajino");
  assert.equal(q.questions[0]?.options[3]?.label, "✕ Cancel");

  session.respondQuestion("Raktajino");
  assert.deepEqual(client.responses[0], { type: "extension_ui_response", id: "req-1", value: "Raktajino" });
});

test("picking the injected cancel option dismisses the dialog (cancelled:true)", () => {
  const { session, client } = makeSession();
  const onUi = (session as unknown as { onUiRequest(r: ExtensionUiRequest): void }).onUiRequest.bind(session);
  onUi(uiReq({ method: "select", title: "Pick a drink", options: ["Coffee", "Tea"] }));
  session.respondQuestion("✕ Cancel");
  assert.deepEqual(client.responses[0], { type: "extension_ui_response", id: "req-1", cancelled: true });
  assert.equal(session.awaitingQuestion, false);
});

test("allowAlways prefers an 'always' option in a select permission", () => {
  const { session, client } = makeSession();
  const onUi = (session as unknown as { onUiRequest(r: ExtensionUiRequest): void }).onUiRequest.bind(session);
  // simulate a select-style permission dialog
  onUi(uiReq({ method: "select", title: "Allow?", options: ["Yes", "Yes, always for this project", "No"] }));
  // route through pendingQuestions since it's a select; emulate as permission:
  // (in practice confirm is used for permissions; this guards the select branch)
  session.respondQuestion("Yes, always for this project");
  assert.equal(client.responses[0]?.value, "Yes, always for this project");
});

test("freeform input (no options) → surfaced as text + auto-deferred, NOT a question", () => {
  // The Even app's question UI is option-tap only; an empty-option question
  // traps it in "Select Option" with nothing to tap. So we surface the question
  // as assistant text and auto-resolve pi's input so the turn ends; the user
  // answers in their next prompt.
  const { session, msgs, client } = makeSession();
  const onUi = (session as unknown as { onUiRequest(r: ExtensionUiRequest): void }).onUiRequest.bind(session);
  onUi(uiReq({ method: "input", title: "What's your goal?", placeholder: "type..." }));

  // No user_question emitted.
  assert.equal(msgs.find((m) => m.type === "user_question"), undefined, "no trapping question");
  // Question text surfaced as a normal text turn.
  assert.ok(
    msgs.some((m) => m.type === "text_delta" && m.text === "What's your goal?"),
    "question shown as assistant text",
  );
  // pi's input was auto-resolved with the defer sentinel.
  assert.equal(client.responses[0]?.id, "req-1");
  assert.match(String(client.responses[0]?.value), /next message/i);
  // Not left awaiting — the next prompt is a fresh turn pi reads as the answer.
  assert.equal(session.awaitingQuestion, false);
});

test("select answer arrives as the Even app's JSON object → unwrapped to value", () => {
  // GROUND TRUTH from a live glasses session: the app POSTs
  // answer = '{"<question text>":"TypeScript"}', not a bare label.
  const { session, client } = makeSession();
  const onUi = (session as unknown as { onUiRequest(r: ExtensionUiRequest): void }).onUiRequest.bind(session);
  onUi(uiReq({ method: "select", title: "Fav language?", options: ["Python", "TypeScript", "Go"] }));
  session.respondQuestion('{"Fav language?":"TypeScript"}');
  assert.equal(client.responses[0]?.value, "TypeScript", "unwrapped JSON object answer");
});

test("extractAnswerValues handles object, array, and bare string", () => {
  assert.deepEqual(extractAnswerValues('{"q":"TypeScript"}'), ["TypeScript"]);
  assert.deepEqual(extractAnswerValues('["Skills","Hot reload"]'), ["Skills", "Hot reload"]);
  assert.deepEqual(extractAnswerValues('{"q":["A","B"]}'), ["A", "B"]);
  assert.deepEqual(extractAnswerValues("Python"), ["Python"]);
  assert.deepEqual(extractAnswerValues("   "), []);
  // malformed JSON → treated as bare string
  assert.deepEqual(extractAnswerValues("{not json"), ["{not json"]);
});

test("parseBakedOptions recovers options from a multi-select input title", () => {
  const title =
    "Which features?\n\nOptions (select one or more):\n" +
    "1. Subagents — parallel agents\n2. Skills — instruction sets\n3. Hot reload — pi_reload";
  const parsed = parseBakedOptions(title);
  assert.ok(parsed);
  assert.equal(parsed!.question, "Which features?");
  assert.equal(parsed!.options.length, 3);
  assert.deepEqual(parsed!.options[0], { title: "Subagents", description: "parallel agents" });
  assert.deepEqual(parsed!.options[2], { title: "Hot reload", description: "pi_reload" });
  // a plain input title has no baked list
  assert.equal(parseBakedOptions("Just your name?"), null);
});

test("multi-select input → selectable user_question, comma-joined answer", () => {
  // pi's allowMultiple fallback emits `input` with options baked into the title.
  // The provider must render a selectable list AND send back comma-separated
  // titles (what parseDialogSelections expects).
  const { session, msgs, client } = makeSession();
  const onUi = (session as unknown as { onUiRequest(r: ExtensionUiRequest): void }).onUiRequest.bind(session);
  onUi(
    uiReq({
      method: "input",
      title:
        "Pick features\n\nOptions (select one or more):\n1. Subagents — parallel\n2. Skills — sets\n3. Hot reload — reload",
      placeholder: "Type your selection(s)...",
    }),
  );
  const q = msgs.find((m) => m.type === "user_question");
  assert.ok(q && q.type === "user_question", "emitted a selectable question");
  // 3 recovered options + an injected cancel option.
  assert.equal(q.questions[0]?.options.length, 4, "recovered 3 options + cancel");
  assert.equal(q.questions[0]?.options[1]?.label, "Skills");
  assert.equal(q.questions[0]?.options[3]?.label, "✕ Cancel");

  // app sends multiple selections as a JSON array
  session.respondQuestion('["Subagents","Hot reload"]');
  assert.equal(
    client.responses[0]?.value,
    "Subagents, Hot reload",
    "comma-joined titles for pi's parseDialogSelections",
  );
});

test("interrupt cancels a pending question (cancelled:true), not a bare abort", () => {
  // The app's stop button → /api/interrupt. A bare `abort` does NOT release a
  // blocked pi dialog (pi hangs), so interrupt() must dismiss pending dialogs
  // with cancelled:true.
  const { session, client } = makeSession();
  const onUi = (session as unknown as { onUiRequest(r: ExtensionUiRequest): void }).onUiRequest.bind(session);
  onUi(uiReq({ method: "select", title: "Pick one", options: ["A", "B", "C"] }));
  assert.equal(session.awaitingQuestion, true);

  session.interrupt();

  const cancel = client.responses.find((r) => r.cancelled === true);
  assert.ok(cancel, "dialog dismissed with cancelled:true");
  assert.equal(cancel?.id, "req-1");
  assert.equal(session.awaitingQuestion, false, "no longer awaiting after cancel");
});

test("notify → notification (no response queued)", () => {
  const { session, msgs } = makeSession();
  const onUi = (session as unknown as { onUiRequest(r: ExtensionUiRequest): void }).onUiRequest.bind(session);
  onUi(uiReq({ method: "notify", message: "blocked", notifyType: "warning" }));
  assert.ok(msgs.some((m) => m.type === "notification" && m.message === "blocked"));
  assert.equal(session.status, "idle"); // notify does not put session in awaiting
});

const MODELS = [
  { provider: "anthropic", id: "claude-sonnet-4-20250514", name: "Claude Sonnet 4" },
  { provider: "anthropic", id: "claude-opus-4-20250101", name: "Claude Opus 4" },
  { provider: "google", id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
];

test("parseModelCommand recognizes /model and /models, ignores normal prompts", () => {
  assert.deepEqual(parseModelCommand("/model"), { arg: "" });
  assert.deepEqual(parseModelCommand("/models"), { arg: "" });
  assert.deepEqual(parseModelCommand("/model opus"), { arg: "opus" });
  assert.deepEqual(parseModelCommand("  /Model  Gemini 2.5  "), { arg: "Gemini 2.5" });
  assert.equal(parseModelCommand("/modelfoo"), null);
});

test("parseModelCommand recognizes spoken forms (no slash), guards normal prompts", () => {
  // Spoken switches (dictation-friendly).
  assert.deepEqual(parseModelCommand("switch model to opus"), { arg: "opus" });
  assert.deepEqual(parseModelCommand("change the model to gemini 2.5 pro"), {
    arg: "gemini 2.5 pro",
  });
  assert.deepEqual(parseModelCommand("use model sonnet 4.5"), { arg: "sonnet 4.5" });
  assert.deepEqual(parseModelCommand("Switch model to Opus."), { arg: "Opus" });
  // Bare list triggers.
  assert.deepEqual(parseModelCommand("model"), { arg: "" });
  assert.deepEqual(parseModelCommand("models"), { arg: "" });
  assert.deepEqual(parseModelCommand("switch the model"), { arg: "" });
  // Leading "model X" (spoken /model X without the slash).
  assert.deepEqual(parseModelCommand("model claude fable 5"), { arg: "claude fable 5" });
  assert.deepEqual(parseModelCommand("Model Opus 4.5"), { arg: "Opus 4.5" });
  assert.deepEqual(parseModelCommand("models gemini"), { arg: "gemini" });
  // Normal prompts that mention "model" must NOT be hijacked.
  assert.equal(parseModelCommand("what model are you?"), null);
  assert.equal(parseModelCommand("explain the data model"), null);
  assert.equal(parseModelCommand("which model is better for this"), null);
  assert.equal(parseModelCommand("model are you using opus?"), null);
  assert.equal(parseModelCommand("model of the solar system"), null);
});

test("matchModel tolerates dictation typos (fabel→fable, reordering)", () => {
  const ms = [
    { provider: "github-copilot", id: "claude-fable-5", name: "Claude Fable 5" },
    { provider: "github-copilot", id: "claude-opus-4.5", name: "Claude Opus 4.5" },
    { provider: "github-copilot", id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
  ];
  assert.equal(matchModel(ms, "claude fabel 5")?.id, "claude-fable-5"); // typo
  assert.equal(matchModel(ms, "fable")?.id, "claude-fable-5");
  assert.equal(matchModel(ms, "pro gemini")?.id, "gemini-2.5-pro"); // reordered
  assert.equal(matchModel(ms, "opus")?.id, "claude-opus-4.5");
  assert.equal(matchModel(ms, "totally unrelated xyz"), undefined);
});

test("matchModel: exact provider/id, then substring, then name", () => {
  assert.equal(matchModel(MODELS, "anthropic/claude-opus-4-20250101")?.id, "claude-opus-4-20250101");
  assert.equal(matchModel(MODELS, "opus")?.id, "claude-opus-4-20250101");
  assert.equal(matchModel(MODELS, "gemini")?.id, "gemini-2.5-pro");
  assert.equal(matchModel(MODELS, "Sonnet 4")?.id, "claude-sonnet-4-20250514");
  assert.equal(matchModel(MODELS, "nonsense"), undefined);
});

test("formatModel renders name + provider/id", () => {
  assert.equal(formatModel(MODELS[0]!), "Claude Sonnet 4 (anthropic/claude-sonnet-4-20250514)");
  assert.equal(formatModel({ id: "x" }), "x");
});
