import { stripVTControlCharacters } from "node:util";
import { RemotePiChannel, safeRemoteBaseUrl, type AttachmentMode, type RemoteEnvelope } from "../remote/channel.js";
import { RemoteStateStore } from "../remote/state.js";
import { summarizePiToolCall } from "./summarize.js";
import {
  CANCEL_OPTION_LABEL,
  FREEFORM_DEFER_SENTINEL,
  extractAnswerValues,
  parseBakedOptions,
} from "./session.js";
import {
  PROVIDER_NAME,
  type Emit,
  type EvenProvider,
  type HistoryItem,
  type ProviderDecision,
  type ProviderInfo,
  type PromptResult,
  type SessionState,
  type SessionSummary,
  type StatusResult,
} from "./events.js";

const MAX_HISTORY = 100;
const MAX_TEXT = 16_000;
const MAX_DELTA = 2_000;
const IDLE_DISCONNECT_MS = 30_000;

export interface RemotePiProviderConfig {
  remoteUrl: string;
  remoteToken: string;
  /** Overrides the durable installation identity when provided. */
  deviceId?: string;
  /** Optional durable relay state. CLI remote mode configures a secure default. */
  statePath?: string;
  reconnectDelayMs?: number;
}

interface RemoteSessionRecord {
  sessionId: string;
  createdAt?: string;
  updatedAt?: string;
  sandboxId?: string;
}

interface ApprovalRequest extends Record<string, unknown> {
  id: string;
  method: "confirm" | "select" | "input" | "editor";
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
}

class RemotePiSession {
  private channel: RemotePiChannel;
  private state: SessionState = "idle";
  private mode: AttachmentMode = "writer";
  private history: HistoryItem[] = [];
  private activeText = "";
  private activeHistoryIndex = -1;
  private toolArgs = new Map<string, Record<string, unknown>>();
  private approvals: ApprovalRequest[] = [];
  private answeringApprovals = new Set<string>();
  private idleTimer?: NodeJS.Timeout;

  constructor(
    readonly sessionId: string,
    private readonly emit: Emit,
    config: RemotePiProviderConfig,
    deviceId: string,
    private readonly store: RemoteStateStore,
    private readonly onIdleClose: () => void,
  ) {
    const restored = store.session(sessionId);
    if (restored) {
      this.state = isSessionState(restored.status) ? restored.status : "idle";
      this.mode = restored.mode;
      this.history = (restored.history ?? []).slice(-MAX_HISTORY);
      this.activeText = restored.activeText ?? "";
      this.activeHistoryIndex = this.activeText && this.history.at(-1)?.role === "assistant" ? this.history.length - 1 : -1;
      this.approvals = (restored.approvals ?? []).map(normalizeApproval).filter((item): item is ApprovalRequest => Boolean(item));
    }
    this.channel = new RemotePiChannel({
      initialState: restored,
      onStateChange: (state) => store.updateChannel(sessionId, state),
      baseUrl: config.remoteUrl,
      token: config.remoteToken,
      sessionId,
      deviceId,
      reconnectDelayMs: config.reconnectDelayMs,
      onSnapshot: (snapshot) => this.onSnapshot(snapshot),
      onEvent: (event) => this.onEvent(event),
      onMode: (mode) => {
        this.mode = mode;
        this.persistProjection();
      },
      onError: (error) => this.send({ type: "error", message: error.message }),
    });
  }

  get status(): SessionState {
    return this.state;
  }

  async start(): Promise<void> {
    await this.channel.ready;
  }

  getHistory(limit: number): HistoryItem[] {
    return this.history.slice(-Math.max(0, limit));
  }

  async prompt(text: string): Promise<void> {
    if (text.length > 12_000) throw new Error("Prompt exceeds 12000-character protocol limit");
    const steer = text.match(/^\/steer\s+([\s\S]+)$/);
    if (steer) return void await this.userCommand("steer", { message: steer[1] });
    if (/^\/abort\s*$/.test(text)) return void await this.userCommand("abort");
    if (/^\/takeover\s*$/.test(text)) {
      await this.userCommand("takeover");
      this.mode = "writer";
      return;
    }

    this.cancelIdleClose();
    const action = this.state === "busy" ? "follow-up" : "prompt";
    const previousState = this.state;
    if (action === "prompt") {
      this.state = "busy";
      // The channel flushes this projection atomically with the pending command.
      this.persistProjection();
      this.send({ type: "status", state: "busy", sessionId: this.sessionId });
    }
    try {
      await this.command(action, { message: text });
    } catch (error) {
      if (action === "prompt") {
        this.state = previousState;
        this.persistProjection(true);
        this.send({ type: "status", state: previousState, sessionId: this.sessionId });
      }
      if (this.state === "idle") this.scheduleIdleClose();
      throw error;
    }
  }

  interrupt(): void {
    void this.userCommand("abort").catch((error) => this.report(error));
  }

  respondPermission(decision: ProviderDecision): void {
    const request = this.approvals.find((approval) => approval.method === "confirm");
    if (!request || this.answeringApprovals.has(request.id)) return;
    this.answeringApprovals.add(request.id);
    void this.answerApproval({
      approvalId: request.id,
      confirmed: decision !== "deny",
    }).then(() => {
      this.removeApproval(request.id);
      this.send({
        type: "permission_result",
        toolName: request.title ?? "Confirm",
        summary: request.message ?? request.title ?? "",
        decision: decision === "deny" ? "denied" : "allowed",
      });
    }).catch((error) => {
      this.answeringApprovals.delete(request.id);
      this.report(error);
    });
  }

  respondQuestion(answer: string): void {
    const request = this.approvals.find((approval) => approval.method !== "confirm");
    if (!request || this.answeringApprovals.has(request.id)) return;
    const values = extractAnswerValues(answer);
    const cancelled = values.length === 0 || values.includes(CANCEL_OPTION_LABEL);
    const value = values.filter((item) => item !== CANCEL_OPTION_LABEL).join(", ");
    this.answeringApprovals.add(request.id);
    void this.answerApproval({
      approvalId: request.id,
      ...(cancelled ? { cancelled: true } : { value }),
    }).then(() => {
      this.removeApproval(request.id);
      this.send({ type: "question_answer", answers: { [request.title ?? ""]: cancelled ? "(cancelled)" : value } });
    }).catch((error) => {
      this.answeringApprovals.delete(request.id);
      this.report(error);
    });
  }

  close(): void {
    this.cancelIdleClose();
    this.channel.close();
  }

  private command(action: string, input: Record<string, unknown> = {}): Promise<unknown> {
    return this.channel.send(action, input);
  }

  private async answerApproval(input: Record<string, unknown>): Promise<unknown> {
    // Choosing an approval is an explicit writer action. Claim the lease first
    // so a stale 409 cannot be cached against this approval attempt.
    await this.channel.send("takeover");
    this.mode = "writer";
    return this.channel.send("approval", input);
  }

  private async userCommand(action: string, input: Record<string, unknown> = {}): Promise<unknown> {
    this.cancelIdleClose();
    try {
      const result = await this.command(action, input);
      if (this.state === "idle") this.scheduleIdleClose();
      return result;
    } catch (error) {
      if (this.state === "idle") this.scheduleIdleClose();
      throw error;
    }
  }

  private onSnapshot(snapshot: RemoteEnvelope): void {
    const messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
    this.history = messages.map(toHistory).filter((item): item is HistoryItem => item !== undefined).slice(-MAX_HISTORY);
    const streaming = snapshot.streamingMessage && typeof snapshot.streamingMessage === "object"
      ? toHistory(snapshot.streamingMessage)
      : undefined;
    this.activeText = streaming?.role === "assistant" ? streaming.text.slice(-MAX_TEXT) : "";
    this.activeHistoryIndex = -1;
    if (streaming) {
      this.addHistory(streaming.role, streaming.text);
      this.activeHistoryIndex = streaming.role === "assistant" ? this.history.length - 1 : -1;
    }

    const remoteState = snapshot.state && typeof snapshot.state === "object"
      ? snapshot.state as Record<string, unknown>
      : {};
    this.state = remoteState.isStreaming === true ? "busy" : "idle";
    this.send({ type: "status", state: this.state, sessionId: this.sessionId });
    if (this.state === "idle") this.scheduleIdleClose();

    this.approvals = [];
    this.answeringApprovals.clear();
    for (const approval of Array.isArray(snapshot.approvals) ? snapshot.approvals : []) {
      const request = normalizeApproval(approval);
      if (request) this.onApproval(request);
    }
    this.persistProjection();
  }

  private onEvent(event: Record<string, unknown>): void {
    this.cancelIdleClose();
    switch (event.type) {
      case "agent_start":
        this.state = "busy";
        this.activeText = "";
        this.activeHistoryIndex = -1;
        this.send({ type: "status", state: "busy", sessionId: this.sessionId });
        break;
      case "agent_settled":
        this.finishTurn();
        break;
      case "message_update":
        this.onMessageUpdate(event);
        break;
      case "message_end": {
        const message = toHistory(event.message);
        if (!message) break;
        if (message.role === "assistant" && this.activeHistoryIndex >= 0) {
          this.history[this.activeHistoryIndex] = message;
        } else if (!sameHistory(this.history.at(-1), message)) {
          this.addHistory(message.role, message.text);
          if (message.role === "user") this.send({ type: "user_prompt", text: message.text });
        }
        break;
      }
      case "tool_execution_start": {
        const id = String(event.toolCallId ?? "tool");
        const name = String(event.toolName ?? "tool");
        if (event.args && typeof event.args === "object") this.toolArgs.set(id, event.args as Record<string, unknown>);
        this.send({ type: "tool_start", name, toolId: id });
        break;
      }
      case "tool_execution_end": {
        const id = String(event.toolCallId ?? "tool");
        const name = String(event.toolName ?? "tool");
        const args = this.toolArgs.get(id) ?? {};
        this.toolArgs.delete(id);
        this.send({
          type: "tool_end",
          name,
          toolId: id,
          summary: summarizePiToolCall(name, args),
          detail: { output: resultText(event.result).slice(-4_000) },
        });
        break;
      }
      case "extension_ui_request": {
        const request = normalizeApproval(event);
        if (request) this.onApproval(request);
        break;
      }
      case "approval_resolved":
        if (typeof event.id === "string") this.removeApproval(event.id);
        break;
      case "error":
      case "extension_error":
        this.send({ type: "error", message: String(event.error ?? event.message ?? "Remote agent error") });
        break;
    }
    this.persistProjection();
  }

  private onMessageUpdate(event: Record<string, unknown>): void {
    const update = event.assistantMessageEvent;
    if (!update || typeof update !== "object") return;
    const assistant = update as Record<string, unknown>;
    switch (assistant.type) {
      case "thinking_start":
        this.send({ type: "status", state: "think_start", sessionId: this.sessionId });
        break;
      case "thinking_end":
        this.send({ type: "status", state: "think_end", sessionId: this.sessionId });
        break;
      case "text_start":
        this.activeText = "";
        this.activeHistoryIndex = -1;
        this.send({ type: "status", state: "text_start", sessionId: this.sessionId });
        break;
      case "text_delta": {
        if (typeof assistant.delta !== "string" || !assistant.delta) return;
        const delta = sanitizeText(assistant.delta);
        this.activeText = (this.activeText + delta).slice(-MAX_TEXT);
        this.updateAssistantHistory(delta);
        for (let offset = 0; offset < delta.length; offset += MAX_DELTA) {
          this.send({ type: "text_delta", text: delta.slice(offset, offset + MAX_DELTA) });
        }
        break;
      }
      case "text_end":
        this.send({ type: "status", state: "text_end", sessionId: this.sessionId });
        break;
    }
  }

  private onApproval(request: ApprovalRequest): void {
    if (this.approvals.some((approval) => approval.id === request.id)) return;
    this.approvals.push(request);
    this.state = "awaiting";
    if (request.method === "confirm") {
      this.send({
        type: "permission_request",
        toolName: request.title ?? "Confirm",
        description: request.title ?? "",
        detail: request.message ?? "",
        toolUseId: request.id,
        options: [{ text: "Yes", key: "allow" }, { text: "No", key: "deny" }],
      });
      return;
    }
    if (request.method === "select") {
      this.send({
        type: "user_question",
        questions: [{
          question: request.title ?? "",
          header: "",
          options: [
            ...(request.options ?? []).map((label) => ({ label, description: "", preview: "" })),
            { label: CANCEL_OPTION_LABEL, description: "Dismiss this question", preview: "" },
          ],
        }],
        toolUseId: request.id,
      });
      return;
    }

    const parsed = parseBakedOptions(request.title ?? "");
    if (parsed?.options.length) {
      this.send({
        type: "user_question",
        questions: [{
          question: parsed.question,
          header: "",
          options: [
            ...parsed.options.map((option) => ({ label: option.title, description: option.description, preview: "" })),
            { label: CANCEL_OPTION_LABEL, description: "Dismiss this question", preview: "" },
          ],
        }],
        toolUseId: request.id,
      });
      return;
    }

    // Even's question overlay cannot enter free text. Keep the draft local by
    // ending this dialog and letting the next dictated prompt answer naturally.
    const question = (request.title ?? request.placeholder ?? "").trim();
    if (question) {
      this.send({ type: "status", state: "text_start", sessionId: this.sessionId });
      this.send({ type: "text_delta", text: question });
      this.send({ type: "status", state: "text_end", sessionId: this.sessionId });
    }
    this.answeringApprovals.add(request.id);
    void this.answerApproval({ approvalId: request.id, value: FREEFORM_DEFER_SENTINEL })
      .then(() => this.removeApproval(request.id))
      .catch((error) => {
        this.answeringApprovals.delete(request.id);
        this.report(error);
      });
  }

  private finishTurn(): void {
    if (this.state === "idle") return;
    this.state = "idle";
    this.activeHistoryIndex = -1;
    this.send({
      type: "result",
      success: true,
      text: "",
      sessionId: this.sessionId,
      costUsd: 0,
      provider: PROVIDER_NAME,
      turns: 0,
      durationMs: 0,
      inputTokens: 0,
      outputTokens: 0,
    });
    this.persistProjection();
    this.send({ type: "status", state: "idle", sessionId: this.sessionId });
    this.scheduleIdleClose();
  }

  private scheduleIdleClose(): void {
    this.cancelIdleClose();
    this.idleTimer = setTimeout(() => {
      this.close();
      this.onIdleClose();
    }, IDLE_DISCONNECT_MS);
    this.idleTimer.unref();
  }

  private cancelIdleClose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private addHistory(role: string, text: string): void {
    text = sanitizeText(text);
    if (!text) return;
    this.history.push({ role, text: text.slice(-MAX_TEXT) });
    if (this.history.length > MAX_HISTORY) this.history.splice(0, this.history.length - MAX_HISTORY);
  }

  private updateAssistantHistory(delta: string): void {
    if (this.activeHistoryIndex < 0 || !this.history[this.activeHistoryIndex]) {
      this.addHistory("assistant", delta);
      this.activeHistoryIndex = this.history.length - 1;
      return;
    }
    const item = this.history[this.activeHistoryIndex]!;
    item.text = (item.text + delta).slice(-MAX_TEXT);
  }

  private removeApproval(id: string): void {
    this.answeringApprovals.delete(id);
    this.approvals = this.approvals.filter((approval) => approval.id !== id);
    if (this.approvals.length === 0 && this.state === "awaiting") this.state = "busy";
    this.persistProjection(true);
  }

  private persistProjection(flush = false): void {
    this.store.updateProjection(this.sessionId, {
      status: this.state,
      history: this.history,
      activeText: this.activeText,
      approvals: this.approvals,
    }, flush);
  }

  private send(message: Parameters<Emit>[1]): void {
    this.emit(this.sessionId, sanitizeRemoteValue(message) as Parameters<Emit>[1]);
  }

  private report(error: unknown): void {
    this.send({ type: "error", message: error instanceof Error ? error.message : String(error) });
  }
}

export function createRemotePiProvider(emit: Emit, config: RemotePiProviderConfig): EvenProvider {
  const baseUrl = safeRemoteBaseUrl(config.remoteUrl);
  const store = new RemoteStateStore(config.statePath, config.deviceId, baseUrl);
  const deviceId = store.deviceId;
  const sessions = new Map<string, RemotePiSession>();
  const knownSessions = new Set<string>(store.sessionIds());

  async function request(path: string, init: RequestInit = {}): Promise<unknown> {
    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${config.remoteToken}`, ...init.headers },
    });
    if (!response.ok) throw new Error(`${response.status} remote request failed`);
    return response.json();
  }

  async function ensureSession(sessionId: string): Promise<RemotePiSession> {
    let session = sessions.get(sessionId);
    if (!session) {
      const created = new RemotePiSession(sessionId, emit, config, deviceId, store, () => {
        if (sessions.get(sessionId) === created) sessions.delete(sessionId);
      });
      session = created;
      sessions.set(sessionId, session);
      try {
        await session.start();
      } catch (error) {
        sessions.delete(sessionId);
        session.close();
        throw error;
      }
    }
    return session;
  }

  async function listSessions(limit: number): Promise<SessionSummary[]> {
    const body = await request("/v1/sessions") as { sessions?: RemoteSessionRecord[] };
    const records = (body.sessions ?? []).slice(-limit).reverse();
    for (const record of records) knownSessions.add(record.sessionId);
    return records.map((record) => ({
      id: record.sessionId,
      title: record.sessionId,
      timestamp: record.updatedAt ?? record.createdAt ?? new Date(0).toISOString(),
      cwd: record.sandboxId ?? "remote",
      provider: PROVIDER_NAME,
      status: sessions.get(record.sessionId)?.status ?? null,
    }));
  }

  async function prompt(sessionId: string | undefined, text: string): Promise<PromptResult> {
    if (!sessionId) {
      const body = await request("/v1/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }) as { session?: RemoteSessionRecord };
      if (!body.session?.sessionId) throw new Error("Remote session creation failed");
      sessionId = body.session.sessionId;
      knownSessions.add(sessionId);
    }
    const session = await ensureSession(sessionId);
    await session.prompt(text);
    return { sessionId, provider: PROVIDER_NAME };
  }

  const provider: EvenProvider = {
    listSessions,
    async getSessionStatus(sessionId) {
      return sessions.get(sessionId)?.status ?? "idle";
    },
    async getInfo(): Promise<ProviderInfo> {
      return { account: {}, model: "remote pi", version: "v1", provider: PROVIDER_NAME };
    },
    async getHistory(sessionId, limit) {
      return (await ensureSession(sessionId)).getHistory(limit);
    },
    prompt,
    respondPermission(sessionId, decision) {
      sessions.get(sessionId)?.respondPermission(decision);
    },
    respondQuestion(sessionId, answer) {
      sessions.get(sessionId)?.respondQuestion(answer);
    },
    interrupt(sessionId) {
      sessions.get(sessionId)?.interrupt();
    },
    getStatus(sessionId): StatusResult | null {
      const session = sessions.get(sessionId);
      if (session) return { state: session.status, provider: PROVIDER_NAME };
      return knownSessions.has(sessionId) ? { state: "idle", provider: PROVIDER_NAME } : null;
    },
    close() {
      try {
        for (const session of sessions.values()) session.close();
      } finally {
        store.close();
      }
    },
  };
  return provider;
}

function isSessionState(value: unknown): value is SessionState {
  return typeof value === "string" && ["busy", "idle", "awaiting", "think_start", "think_end", "text_start", "text_end"].includes(value);
}

function normalizeApproval(value: unknown): ApprovalRequest | undefined {
  if (!value || typeof value !== "object") return;
  const request = value as Record<string, unknown>;
  if (typeof request.id !== "string" || !["confirm", "select", "input", "editor"].includes(String(request.method))) return;
  if ([request.title, request.message, request.placeholder].some((field) => field !== undefined && typeof field !== "string")) return;
  if (request.options !== undefined && (!Array.isArray(request.options) || request.options.some((option) => typeof option !== "string"))) return;
  const text = (field: unknown) => typeof field === "string" ? sanitizeText(field).slice(0, 4_000) : undefined;
  return {
    id: request.id,
    method: request.method as ApprovalRequest["method"],
    title: text(request.title),
    message: text(request.message),
    placeholder: text(request.placeholder),
    options: Array.isArray(request.options)
      ? request.options.filter((option): option is string => typeof option === "string").slice(0, 50).map((option) => sanitizeText(option).slice(0, 1_000))
      : undefined,
  };
}

function toHistory(value: unknown): HistoryItem | undefined {
  if (!value || typeof value !== "object") return;
  const message = value as Record<string, unknown>;
  if (typeof message.role !== "string") return;
  let text = "";
  if (typeof message.content === "string") text = message.content;
  else if (Array.isArray(message.content)) {
    text = message.content
      .filter((part): part is Record<string, unknown> => Boolean(part && typeof part === "object"))
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => String(part.text))
      .join("");
  }
  text = sanitizeText(text);
  return text ? { role: message.role, text: text.slice(-MAX_TEXT) } : undefined;
}

function sameHistory(left: HistoryItem | undefined, right: HistoryItem): boolean {
  return left?.role === right.role && left.text === right.text;
}

function sanitizeText(value: string): string {
  return stripVTControlCharacters(value).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

function sanitizeRemoteValue(value: unknown): unknown {
  if (typeof value === "string") return sanitizeText(value);
  if (Array.isArray(value)) return value.map(sanitizeRemoteValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitizeRemoteValue(item)]));
  }
  return value;
}

function resultText(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const content = (value as Record<string, unknown>).content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is Record<string, unknown> => Boolean(part && typeof part === "object"))
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => String(part.text))
    .join("\n");
}
