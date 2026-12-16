import { PiRpcClient, type PiRpcClientOptions } from "../rpc/client.js";
import type {
  ExtensionUiRequest,
  MessageUpdateEvent,
  QueueUpdateEvent,
  RpcInbound,
  RpcModel,
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
} from "../rpc/types.js";
import { summarizePiToolCall } from "./summarize.js";
import type { Emit, EvenMessage, ProviderDecision, SessionState } from "./events.js";
import { PROVIDER_NAME } from "./events.js";

/**
 * Resolves a freeform pi `input` dialog so its turn ends. pi reads this as a
 * non-answer and the user replies in their next prompt (conversational
 * freeform), since the Even app has no text-entry UI.
 */
export const FREEFORM_DEFER_SENTINEL = "(The user will answer in their next message.)";

/**
 * Label for an injected cancel choice in selectable questions. The Even app's
 * gestures don't reliably hit /api/interrupt during a question, and its
 * question UI is option-tap only — so the guaranteed way to let the user back
 * out is a tappable option. Picking it dismisses pi's dialog with cancelled.
 */
export const CANCEL_OPTION_LABEL = "✕ Cancel";

/** Labels for the synthetic keep/cancel question shown when a steer is queued. */
export const KEEP_OPTION_LABEL = "✓ Keep";
export const CANCEL_PENDING_LABEL = "✕ Cancel pending";

/**
 * Recognize a cancel intent typed/dictated into the chat box — the reliable
 * cancel affordance on the glasses (the app's stop gesture is unreliable and
 * its UI is not ours to edit). Anchored short phrases only, so normal prompts
 * ("cancel my subscription", "what does cancel do?") pass through to pi.
 */
export function parseCancelCommand(text: string): boolean {
  const t = (text ?? "").trim().replace(/[.?!]+$/, "").toLowerCase();
  if (!t) return false;
  if (/^\/(cancel|stop)$/.test(t)) return true;
  if (/^never\s?mind$/.test(t)) return true;
  if (/^(cancel|stop)(\s+(that|it|this|please|now))?$/.test(t)) return true;
  if (/^(cancel|stop)\s+(the\s+)?(reply|response|generation|turn|agent|queue|pending(\s+(message|send|chat))?)$/.test(t)) return true;
  if (/^cancel\s+(my\s+|the\s+)?(last|pending)\s+(message|reply|prompt|send|chat)$/.test(t)) return true;
  return false;
}

/** Human label for a model: "name (provider/id)". */
export function formatModel(m: RpcModel): string {
  const id = m.provider && m.id ? `${m.provider}/${m.id}` : (m.id ?? "");
  return m.name ? `${m.name}${id ? ` (${id})` : ""}` : id || "unknown";
}

/**
 * Fuzzy-pick a model by free-text pattern. Matches against provider/id and
 * name, case-insensitive: exact provider/id first, then substring on the
 * "provider/id" string, then substring on the name. Returns undefined if no
 * match (caller reports the available list).
 */
export function matchModel(models: RpcModel[], pattern: string): RpcModel | undefined {
  const p = pattern.trim().toLowerCase();
  if (!p) return undefined;
  const full = (m: RpcModel) => `${m.provider ?? ""}/${m.id ?? ""}`.toLowerCase();
  const exact =
    models.find((m) => full(m) === p) ??
    models.find((m) => (m.id ?? "").toLowerCase() === p) ??
    models.find((m) => full(m).includes(p)) ??
    models.find((m) => (m.name ?? "").toLowerCase().includes(p));
  if (exact) return exact;

  // Dictation-tolerant fallback: split the spoken phrase into word tokens and
  // score each model by how many tokens fuzzily appear in its name/id. Handles
  // typos ("fabel"→"fable"), reordering, and missing/extra words.
  const tokens = p.split(/[\s/.-]+/).filter((t) => t.length >= 2);
  if (tokens.length === 0) return undefined;

  let best: RpcModel | undefined;
  let bestScore = 0;
  for (const m of models) {
    const hay = `${m.name ?? ""} ${full(m)}`.toLowerCase();
    const hayTokens = hay.split(/[\s/.()-]+/).filter(Boolean);
    let score = 0;
    for (const tok of tokens) {
      if (hay.includes(tok)) score += 1;
      else if (hayTokens.some((h) => closeEnough(tok, h))) score += 0.8;
    }
    if (score > bestScore) {
      bestScore = score;
      best = m;
    }
  }
  // Require at least one solid token hit to avoid wild matches.
  return bestScore >= 1 ? best : undefined;
}

/** True if two short tokens are within edit-distance 1 (typo/transposition). */
function closeEnough(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length < 3 || b.length < 3) return false;
  return levenshtein(a, b) <= 1;
}

/** Classic Levenshtein edit distance (small strings only). */
function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => i);
  for (let j = 1; j <= b.length; j++) {
    let prev = dp[0]!;
    dp[0] = j;
    for (let i = 1; i <= a.length; i++) {
      const tmp = dp[i]!;
      dp[i] = Math.min(
        dp[i]! + 1,
        dp[i - 1]! + 1,
        prev + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      prev = tmp;
    }
  }
  return dp[a.length]!;
}

/**
 * Parse a `/model` (or `/models`) command out of a prompt. Returns null when
 * the text isn't a model command, so normal prompts pass through untouched.
 */
export function parseModelCommand(text: string): { arg: string } | null {
  const t = text.trim().replace(/[.?!]+$/, ""); // drop trailing punctuation from dictation
  // Slash form: "/model", "/models opus".
  let m = t.match(/^\/models?(?:\s+(.*))?$/i);
  if (m) return { arg: (m[1] ?? "").trim() };

  // Spoken forms (dictation won't say "/"): "switch/change/set model to X",
  // "use model X", "switch the model", or a bare "model" / "models". The verb
  // + "model" anchor keeps normal prompts ("what model are you?") from matching.
  m = t.match(
    /^(?:please\s+)?(?:switch|change|set|use|pick|select)\s+(?:the\s+)?models?\b(?:\s+(?:to|=)\s*)?(.*)$/i,
  );
  if (m) return { arg: (m[1] ?? "").trim() };

  // Leading "model X" / "models X" (spoken "/model X" without the slash), e.g.
  // "model claude fable 5". Require the arg to look like a model name, not a
  // question — reject if it starts with a question/grammar word so prompts like
  // "model are you using?" or "model questions" pass through to pi.
  m = t.match(/^models?\s+(?:to\s+)?(.+)$/i);
  if (m) {
    const arg = m[1]!.trim();
    const QUESTIONY = /^(?:are|is|was|do|does|did|can|could|would|should|will|of|for|that|this|the|a|an|in|on|with|about|you|your|we|i|name|names|question|questions|context|info|information)\b/i;
    if (!QUESTIONY.test(arg)) return { arg };
  }

  // Bare "model" / "models" (list).
  if (/^models?$/i.test(t)) return { arg: "" };

  return null;
}

/**
 * One pi conversation, exposed in even-terminal's vocabulary.
 *
 * Owns a PiRpcClient, translates its RPC event stream into EvenMessages via
 * `emit`, and tracks the pending approval/question dialogs so the provider's
 * respondPermission / respondQuestion can answer them by RPC id.
 */
export class PiSession {
  private client: PiRpcClient | null = null;
  sessionId: string | undefined;
  private _busy = false;
  private turnStartMs = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private totalTokens = 0;
  private costUsd = 0;
  private turns = 0;
  private currentBlock: "thinking" | "text" | null = null;
  /** tool args captured at tool_execution_start, keyed by toolCallId. */
  private toolArgs = new Map<string, Record<string, unknown>>();

  /** FIFO of pending permission dialogs (Bash/etc. confirm requests). */
  private pendingPermissions: ExtensionUiRequest[] = [];
  /** FIFO of pending question dialogs (ask_user → select). */
  private pendingQuestions: ExtensionUiRequest[] = [];
  /** Request ids whose `input` dialog is really a multi-select (comma-joined). */
  private multiSelectInputs = new Set<string>();
  /** Last queue_update from pi: steering/follow-up texts waiting to run. */
  private queued: { steering: string[]; followUp: string[] } = { steering: [], followUp: [] };
  /** Our synthetic keep/cancel question for a queued steer (NOT a pi dialog). */
  private queueQuestionActive = false;
  private queueQuestionTitle = "";
  private queueQuestionSeq = 0;

  constructor(
    private readonly emit: Emit,
    private readonly opts: PiRpcClientOptions & { queueAffordance?: "question" | "notification" },
  ) {}

  get busy(): boolean {
    return this._busy;
  }

  /** True when a user_question (ask_user / freeform input) is awaiting an answer. */
  get awaitingQuestion(): boolean {
    return this.pendingQuestions.length > 0;
  }

  get status(): SessionState {
    if (this.pendingPermissions.length > 0 || this.pendingQuestions.length > 0) return "awaiting";
    return this._busy ? "busy" : "idle";
  }

  private send(msg: EvenMessage): void {
    this.emit(this.sessionId ?? "", msg);
  }

  async start(): Promise<void> {
    const client = new PiRpcClient({
      ...this.opts,
      onStderr: (line) => {
        if (line.trim()) console.error(`[pi stderr] ${line}`);
      },
    });
    this.client = client;
    client.on("event", (e: RpcInbound) => this.onEvent(e));
    client.on("ui_request", (r: ExtensionUiRequest) => this.onUiRequest(r));
    client.on("exit", () => {
      this._busy = false;
      this.send({ type: "status", state: "idle", sessionId: this.sessionId });
    });
    client.on("error", (err: Error) => this.send({ type: "error", message: err.message }));
    client.start();

    // Learn the session id up front.
    try {
      const res = await client.send({ type: "get_state" });
      const data = res.data as { sessionId?: string } | undefined;
      if (data?.sessionId) this.sessionId = data.sessionId;
    } catch {
      /* non-fatal; id may arrive with events */
    }
  }

  async run(text: string): Promise<void> {
    if (!this.client) throw new Error("session not started");

    // Spoken/typed cancel ("cancel", "stop", "/cancel", "never mind", …):
    // drop anything pending and stop — never forwarded to pi as a prompt.
    if (parseCancelCommand(text)) {
      this.send({ type: "user_prompt", text });
      await this.interrupt();
      return;
    }

    // Intercept /model commands: the Even app has no model picker, so the user
    // switches by typing "/model <name>". Handle it here instead of sending it
    // to pi as a prompt.
    const modelCmd = parseModelCommand(text);
    if (modelCmd) {
      this.send({ type: "user_prompt", text });
      await this.handleModelCommand(modelCmd.arg);
      return;
    }

    this.send({ type: "user_prompt", text });
    this._busy = true;
    this.turnStartMs = Date.now();
    this.inputTokens = 0;
    this.outputTokens = 0;
    this.totalTokens = 0;
    this.costUsd = 0;
    this.turns = 0;
    this.currentBlock = null;
    this.send({ type: "status", state: "busy", sessionId: this.sessionId });
    await this.client.send({ type: "prompt", message: text });
  }

  /** Steer a prompt into a running turn (even-terminal calls prompt() again). */
  async steer(text: string): Promise<void> {
    if (!this.client) throw new Error("session not started");
    // "cancel" said mid-turn stops the turn instead of queueing another steer.
    if (parseCancelCommand(text)) {
      this.send({ type: "user_prompt", text });
      await this.interrupt();
      return;
    }
    this.send({ type: "user_prompt", text });
    await this.client.send({ type: "prompt", message: text, streamingBehavior: "steer" });
  }

  /**
   * Handle `/model` (list) and `/model <pattern>` (switch). Replies as a normal
   * assistant text turn so it shows on the glasses, then returns to idle — no
   * LLM round-trip, no subprocess restart (pi's set_model switches in place).
   */
  private async handleModelCommand(arg: string): Promise<void> {
    const reply = (text: string) => {
      this.send({ type: "status", state: "text_start", sessionId: this.sessionId });
      this.send({ type: "text_delta", text });
      this.send({ type: "status", state: "text_end", sessionId: this.sessionId });
      this.send({ type: "status", state: "idle", sessionId: this.sessionId });
    };
    if (!this.client) return reply("Not connected.");

    let models: RpcModel[] = [];
    try {
      const res = await this.client.send({ type: "get_available_models" });
      const data = res.data as { models?: RpcModel[] } | undefined;
      models = data?.models ?? [];
    } catch (err) {
      return reply(`Couldn't list models: ${(err as Error).message}`);
    }

    if (!arg) {
      if (models.length === 0) return reply("No models configured.");
      const list = models.map((m, i) => `${i + 1}. ${formatModel(m)}`).join("\n");
      return reply(`Available models (say "/model <name>" to switch):\n${list}`);
    }

    const picked = matchModel(models, arg);
    if (!picked) {
      const list = models.map((m) => `• ${formatModel(m)}`).join("\n");
      return reply(`No model matches "${arg}". Available:\n${list}`);
    }

    try {
      const res = await this.client.send({
        type: "set_model",
        provider: picked.provider ?? "",
        modelId: picked.id ?? "",
      });
      if (!res.success) return reply(`Switch failed: ${res.error ?? "unknown error"}`);
      const now = (res.data as RpcModel | undefined) ?? picked;
      reply(`✓ Switched to ${formatModel(now)}`);
    } catch (err) {
      reply(`Switch failed: ${(err as Error).message}`);
    }
  }

  async interrupt(): Promise<void> {
    // Cancel any open dialog FIRST. pi blocks on extension_ui_request dialogs
    // (select/confirm/input); a bare `abort` does NOT release them — pi just
    // hangs. The clean dismissal is extension_ui_response{cancelled:true}, which
    // lets pi finish the turn understanding the user cancelled.
    const pending = [...this.pendingQuestions, ...this.pendingPermissions];
    this.pendingQuestions = [];
    this.pendingPermissions = [];
    this.multiSelectInputs.clear();
    for (const req of pending) {
      this.client?.respondUi({ type: "extension_ui_response", id: req.id, cancelled: true });
    }
    this.dismissQueueQuestion("(cancelled)");
    // Clear queued steering/follow-ups BEFORE abort: pi documents that abort
    // CONTINUES queued messages when they remain — a bare abort would let an
    // accidental send survive Stop and run at the next turn boundary.
    const dropped = await this.clearQueue();
    if (dropped !== null && dropped.length === 0) this.announce("✕ Cancelled.");
    // Also abort active generation (covers the no-dialog "stop the agent" case).
    this.client?.fire({ type: "abort" });
  }

  /**
   * Drop queued steering/follow-up messages WITHOUT aborting the running turn
   * — cancel an accidental pending send while the legitimate reply continues.
   */
  async cancelPending(): Promise<void> {
    this.dismissQueueQuestion("(cancelled)");
    const dropped = await this.clearQueue();
    if (dropped !== null && dropped.length === 0) this.announce("✕ Nothing pending to cancel.");
  }

  /**
   * Send clear_queue and surface the dropped texts on the glasses.
   * Returns the dropped texts, or null if the command failed (error surfaced;
   * callers still abort — stopping generation is the concrete recovery).
   */
  private async clearQueue(): Promise<string[] | null> {
    if (!this.client) return [];
    try {
      const res = await this.client.send({ type: "clear_queue" });
      const data = res.data as { steering?: string[]; followUp?: string[] } | undefined;
      const dropped = [...(data?.steering ?? []), ...(data?.followUp ?? [])];
      this.queued = { steering: [], followUp: [] };
      if (dropped.length > 0) {
        this.announce(`✕ Cancelled — dropped: ${dropped.map((t) => `"${t}"`).join(", ")}`);
      }
      return dropped;
    } catch (err) {
      this.send({ type: "error", message: `clear_queue failed: ${(err as Error).message}` });
      return null;
    }
  }

  /** Show a short confirmation as assistant text (no LLM round-trip). */
  private announce(text: string): void {
    this.send({ type: "status", state: "text_start", sessionId: this.sessionId });
    this.send({ type: "text_delta", text });
    this.send({ type: "status", state: "text_end", sessionId: this.sessionId });
  }

  /** Dismiss our synthetic queue question so the app doesn't leave it stale. */
  private dismissQueueQuestion(answer: string): void {
    if (!this.queueQuestionActive) return;
    this.queueQuestionActive = false;
    this.send({ type: "question_answer", answers: { [this.queueQuestionTitle]: answer } });
  }

  /** Surface a newly queued steer: tappable Keep/Cancel, or a notification. */
  private surfaceQueue(): void {
    const texts = [...this.queued.steering, ...this.queued.followUp];
    if (texts.length === 0) return;
    const quoted = texts.map((t) => `"${t}"`).join(", ");
    if (this.opts.queueAffordance === "notification") {
      this.send({
        type: "notification",
        title: "pending",
        message: `Queued: ${quoted} — say "cancel" to drop it.`,
      });
      return;
    }
    this.queueQuestionActive = true;
    this.queueQuestionTitle = `Pending: ${quoted}`;
    this.send({
      type: "user_question",
      questions: [
        {
          question: this.queueQuestionTitle,
          header: "",
          options: [
            { label: KEEP_OPTION_LABEL, description: "Let it run after this reply", preview: "" },
            { label: CANCEL_PENDING_LABEL, description: "Drop it without stopping this reply", preview: "" },
          ],
        },
      ],
      toolUseId: `queue-${++this.queueQuestionSeq}`,
    });
  }

  async stop(): Promise<void> {
    await this.client?.stop();
    this.client = null;
  }

  // ── Dialog responses ──────────────────────────────────────────────────────

  respondPermission(decision: ProviderDecision): void {
    const req = this.pendingPermissions.shift();
    if (!req || !this.client) return;
    // pi permission dialogs come through as `confirm` (yes/no) or `select`.
    if (req.method === "confirm") {
      this.client.respondUi({
        type: "extension_ui_response",
        id: req.id,
        confirmed: decision !== "deny",
      });
    } else {
      // select: map decision → option string. Allow/allowAlways pick an
      // affirmative option; deny picks a negative one. Best-effort by label.
      const opts = req.options ?? [];
      const want = decision === "deny" ? /no|deny|block|reject|cancel/i : /yes|allow|approve|ok/i;
      const wantAlways = /always|session|project/i;
      let choice =
        (decision === "allowAlways" ? opts.find((o) => wantAlways.test(o)) : undefined) ??
        opts.find((o) => want.test(o)) ??
        opts[0];
      this.client.respondUi({ type: "extension_ui_response", id: req.id, value: choice });
    }
    this.emitPermissionResult(req, decision);
  }

  async respondQuestion(answer: string): Promise<void> {
    const req = this.pendingQuestions.shift();
    if (!req) {
      // No pi dialog pending — this may be an answer to our synthetic
      // keep/cancel question for a queued steer.
      if (this.queueQuestionActive) {
        const values = extractAnswerValues(answer);
        const cancel =
          values.includes(CANCEL_PENDING_LABEL) || values.some((v) => parseCancelCommand(v));
        this.dismissQueueQuestion(cancel ? "(cancelled)" : "(kept)");
        if (cancel) await this.cancelPending();
      }
      return;
    }
    if (!this.client) return;

    // The Even app sends the answer as a JSON object keyed by question text
    // (e.g. {"What's your favorite language?":"TypeScript"}), an array, or a
    // bare string. Normalize to the selected value(s).
    const values = extractAnswerValues(answer);

    // The injected cancel option — or a spoken/typed "cancel" — dismisses pi's
    // dialog instead of answering.
    if (
      values.includes(CANCEL_OPTION_LABEL) ||
      values.length === 0 ||
      values.some((v) => parseCancelCommand(v))
    ) {
      this.multiSelectInputs.delete(req.id);
      this.client.respondUi({ type: "extension_ui_response", id: req.id, cancelled: true });
      this.send({ type: "question_answer", answers: { [req.title ?? ""]: "(cancelled)" } });
      return;
    }

    let value: string;
    if (this.multiSelectInputs.has(req.id)) {
      // pi's multi-select input fallback parses a comma-separated list of
      // option titles (parseDialogSelections splits on ",").
      this.multiSelectInputs.delete(req.id);
      value = values.filter((v) => v !== CANCEL_OPTION_LABEL).join(", ");
    } else {
      value = values[0] ?? answer;
    }

    this.client.respondUi({ type: "extension_ui_response", id: req.id, value });
    this.send({ type: "question_answer", answers: { [req.title ?? ""]: value } });
  }

  private emitPermissionResult(req: ExtensionUiRequest, decision: ProviderDecision): void {
    this.send({
      type: "permission_result",
      toolName: String(req.title ?? "tool"),
      summary: String(req.message ?? req.title ?? ""),
      decision: decision === "allowAlways" ? "always" : decision === "allow" ? "allowed" : "denied",
    });
  }

  // ── Inbound RPC → EvenMessage translation ─────────────────────────────────

  private onUiRequest(req: ExtensionUiRequest): void {
    switch (req.method) {
      case "confirm": {
        this.pendingPermissions.push(req);
        this.send({
          type: "permission_request",
          toolName: String(req.title ?? "Confirm"),
          description: String(req.title ?? ""),
          detail: String(req.message ?? ""),
          toolUseId: req.id,
          options: [
            { text: "Yes", key: "allow" },
            { text: "No", key: "deny" },
          ],
        });
        break;
      }
      case "select": {
        // ask_user (pi-ask-user) degrades to select in RPC mode. Append a
        // tappable cancel option so the user can always back out (gestures
        // don't reliably reach /api/interrupt during a question).
        const opts = req.options ?? [];
        this.pendingQuestions.push(req);
        this.send({
          type: "user_question",
          questions: [
            {
              question: String(req.title ?? ""),
              header: "",
              options: [
                ...opts.map((label) => ({ label, description: "", preview: "" })),
                { label: CANCEL_OPTION_LABEL, description: "Dismiss this question", preview: "" },
              ],
            },
          ],
          toolUseId: req.id,
        });
        break;
      }
      case "input":
      case "editor": {
        // pi-ask-user's multi-select fallback degrades to `input`, baking the
        // options into the title as "Options (select one or more):\n1. Foo — …".
        // Recover them so the glasses get a real selectable list instead of a
        // blank text prompt. (Single-select + freeform comes through as `select`.)
        const parsed = parseBakedOptions(String(req.title ?? ""));
        if (parsed && parsed.options.length > 0) {
          this.multiSelectInputs.add(req.id);
          this.pendingQuestions.push(req);
          this.send({
            type: "user_question",
            questions: [
              {
                question: parsed.question,
                header: "",
                options: [
                  ...parsed.options.map((o) => ({
                    label: o.title,
                    description: o.description,
                    preview: "",
                  })),
                  { label: CANCEL_OPTION_LABEL, description: "Dismiss this question", preview: "" },
                ],
              },
            ],
            toolUseId: req.id,
          });
          break;
        }
        // Pure freeform input (no options): ask_user with allowFreeform and no
        // choices, or the optional-comment step. The Even app's question UI is
        // option-tap ONLY — an empty-option question traps it in "Select Option"
        // mode with nothing to tap and no text field, hanging pi forever.
        //
        // So we DON'T emit a user_question. Instead we surface the question as
        // normal assistant text and immediately resolve pi's input dialog with a
        // sentinel telling pi the user will answer next. pi's turn ends, the
        // question shows as chat text, and the user's next prompt is read as the
        // answer in context. (Conversational freeform — the natural G2 UX.)
        const questionText = String(req.title ?? req.placeholder ?? "").trim();
        if (questionText) {
          this.send({ type: "status", state: "text_start", sessionId: this.sessionId });
          this.send({ type: "text_delta", text: questionText });
          this.send({ type: "status", state: "text_end", sessionId: this.sessionId });
        }
        this.client?.respondUi({
          type: "extension_ui_response",
          id: req.id,
          value: FREEFORM_DEFER_SENTINEL,
        });
        break;
      }
      case "notify": {
        this.send({
          type: "notification",
          title: String(req.notifyType ?? "info"),
          message: String(req.message ?? ""),
        });
        break;
      }
      // setStatus/setWidget/setTitle/set_editor_text: ignored (fire-and-forget).
    }
  }

  private onEvent(e: RpcInbound): void {
    switch (e.type) {
      case "message_update":
        this.onMessageUpdate(e as MessageUpdateEvent);
        break;
      case "tool_execution_start": {
        const t = e as ToolExecutionStartEvent;
        if (t.args) this.toolArgs.set(t.toolCallId, t.args);
        this.send({ type: "tool_start", name: t.toolName, toolId: t.toolCallId });
        break;
      }
      case "tool_execution_end": {
        const t = e as ToolExecutionEndEvent;
        const args = this.toolArgs.get(t.toolCallId) ?? {};
        this.toolArgs.delete(t.toolCallId);
        const output = (t.result?.content ?? [])
          .filter((b) => b.type === "text")
          .map((b) => b.text ?? "")
          .join("\n");
        this.send({
          type: "tool_end",
          name: t.toolName,
          toolId: t.toolCallId,
          summary: summarizePiToolCall(t.toolName, args),
          detail: { input: args, output },
        });
        break;
      }
      case "turn_end": {
        // turn_end carries cumulative message.usage (totalTokens + cost.total).
        this.turns += 1;
        const usage = (e as { message?: { usage?: PiUsage } }).message?.usage;
        if (usage) {
          this.inputTokens = usage.input ?? this.inputTokens;
          this.outputTokens = usage.output ?? this.outputTokens;
          this.totalTokens = usage.totalTokens ?? this.totalTokens;
          this.costUsd = usage.cost?.total ?? this.costUsd;
          this.send({
            type: "running_stats",
            durationMs: this.turnStartMs ? Date.now() - this.turnStartMs : 0,
            inputTokens: this.inputTokens,
            outputTokens: this.outputTokens,
          });
        }
        break;
      }
      case "agent_end":
        this.onAgentEnd();
        break;
      case "queue_update": {
        // pi reports queued steering/follow-up texts. Surface a newly queued
        // item so an accidental send is visible and cancellable; auto-dismiss
        // our question once the queue drains (the steer was consumed).
        const q = e as QueueUpdateEvent;
        const steering = q.steering ?? [];
        const followUp = q.followUp ?? [];
        const wasEmpty = this.queued.steering.length + this.queued.followUp.length === 0;
        this.queued = { steering, followUp };
        if (steering.length + followUp.length === 0) {
          this.dismissQueueQuestion("(sent)");
        } else if (wasEmpty) {
          this.surfaceQueue();
        }
        break;
      }
      case "error":
      case "extension_error": {
        const msg = (e as { error?: string; message?: string }).error ?? (e as { message?: string }).message ?? "error";
        this.send({ type: "error", message: msg });
        break;
      }
    }
  }

  private onMessageUpdate(e: MessageUpdateEvent): void {
    const a = e.assistantMessageEvent;
    switch (a.type) {
      case "thinking_start":
        this.currentBlock = "thinking";
        this.send({ type: "status", state: "think_start", sessionId: this.sessionId });
        break;
      case "thinking_end":
        this.currentBlock = null;
        this.send({ type: "status", state: "think_end", sessionId: this.sessionId });
        break;
      case "text_start":
        this.currentBlock = "text";
        this.send({ type: "status", state: "text_start", sessionId: this.sessionId });
        break;
      case "text_end":
        this.currentBlock = null;
        this.send({ type: "status", state: "text_end", sessionId: this.sessionId });
        break;
      case "text_delta":
        if (a.delta) this.send({ type: "text_delta", text: a.delta });
        break;
      // toolcall_* deltas are covered by tool_execution_* events.
    }
  }

  private onAgentEnd(): void {
    this._busy = false;
    this.send({
      type: "result",
      success: true,
      text: "",
      sessionId: this.sessionId ?? "",
      costUsd: this.costUsd,
      provider: PROVIDER_NAME,
      turns: this.turns,
      durationMs: this.turnStartMs ? Date.now() - this.turnStartMs : 0,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
    });
    this.send({ type: "status", state: "idle", sessionId: this.sessionId });
  }
}

interface PiUsage {
  input?: number;
  output?: number;
  totalTokens?: number;
  cost?: { total?: number };
}

/**
 * The Even app returns a question answer in one of a few shapes:
 *   - a JSON object keyed by question text: {"What's your fav?":"TypeScript"}
 *   - a JSON array of selected labels: ["Skills","Hot reload"]
 *   - a bare string: "TypeScript"
 * Normalize all of them to an ordered list of selected values.
 */
export function extractAnswerValues(answer: string): string[] {
  const trimmed = (answer ?? "").trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((v) => String(v).trim()).filter(Boolean);
      }
      if (parsed && typeof parsed === "object") {
        return Object.values(parsed as Record<string, unknown>)
          .flatMap((v) => (Array.isArray(v) ? v : [v]))
          .map((v) => String(v).trim())
          .filter(Boolean);
      }
    } catch {
      // fall through to bare-string handling
    }
  }
  return [trimmed];
}

/**
 * pi-ask-user's multi-select fallback (RPC mode) bakes options into an `input`
 * dialog title as:
 *   "<question>\n\nOptions (select one or more):\n1. Title — description\n2. …"
 * Parse it back into a real question + option list so the glasses can render a
 * selectable dialog. Returns null when no baked option list is present.
 */
export function parseBakedOptions(
  title: string,
): { question: string; options: Array<{ title: string; description: string }> } | null {
  const marker = title.indexOf("Options (select one or more):");
  if (marker === -1) return null;
  const question = title.slice(0, marker).replace(/\n+$/, "").trim();
  const list = title.slice(marker + "Options (select one or more):".length);
  const options: Array<{ title: string; description: string }> = [];
  for (const rawLine of list.split("\n")) {
    const line = rawLine.trim();
    const m = line.match(/^\d+\.\s+(.*)$/);
    if (!m) continue;
    const body = m[1]!;
    const dash = body.indexOf(" — ");
    if (dash >= 0) {
      options.push({ title: body.slice(0, dash).trim(), description: body.slice(dash + 3).trim() });
    } else {
      options.push({ title: body.trim(), description: "" });
    }
  }
  return { question: question || title.trim(), options };
}
