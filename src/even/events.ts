// even-terminal's normalized message types — the events the Even phone app
// renders onto the G2. Mirrors what claude/codex providers emit via emit().
// Source of truth: @evenrealities/even-terminal dist/claude/session.js.

export type SessionState =
  | "busy"
  | "idle"
  | "awaiting"
  | "think_start"
  | "think_end"
  | "text_start"
  | "text_end";

export type EvenMessage =
  | { type: "status"; state: SessionState; sessionId?: string }
  | { type: "text_delta"; text: string }
  | { type: "tool_start"; name: string; toolId: string }
  | {
      type: "tool_end";
      name: string;
      toolId: string;
      summary: string;
      detail?: { input?: unknown; output?: string };
    }
  | { type: "task_progress"; completed: number; total: number; current: string }
  | { type: "running_stats"; durationMs: number; inputTokens: number; outputTokens: number }
  | {
      type: "permission_request";
      toolName: string;
      description: string;
      detail: string;
      toolUseId: string;
      options: Array<{ text: string; key: string }>;
      suggestions?: unknown;
    }
  | { type: "permission_result"; toolName: string; summary: string; decision: "allowed" | "always" | "denied" }
  | {
      type: "user_question";
      questions: Array<{
        question: string;
        header: string;
        options: Array<{ label: string; description: string; preview: string }>;
      }>;
      toolUseId: string;
    }
  | { type: "question_answer"; answers: Record<string, string> }
  | { type: "user_prompt"; text: string }
  | { type: "notification"; title: string; message: string }
  | {
      type: "result";
      success: boolean;
      text: string;
      sessionId: string;
      costUsd: number;
      provider: string;
      turns: number;
      durationMs: number;
      inputTokens: number;
      outputTokens: number;
    }
  | { type: "error"; message: string };

/** The callback even-terminal hands every provider. */
export type Emit = (sessionId: string, msg: EvenMessage) => void;

// ── The provider contract even-terminal's routes consume ────────────────────
// (from dist/routes/core.js + dist/claude/provider.js return shape)

export type ProviderDecision = "allow" | "allowAlways" | "deny";

export interface SessionSummary {
  id: string;
  title: string;
  timestamp: string;
  cwd: string;
  provider: string;
  status: SessionState | null;
}

export interface ProviderInfo {
  account: Record<string, string>;
  model: string;
  version: string;
  provider: string;
}

export interface HistoryItem {
  role: string;
  text: string;
}

export interface PromptResult {
  sessionId: string;
  provider: string;
}

export interface StatusResult {
  state: SessionState;
  provider: string;
}

export interface EvenProvider {
  listSessions(limit: number, cwd?: string): Promise<SessionSummary[]>;
  getSessionStatus(sessionId: string): Promise<SessionState>;
  getInfo(): Promise<ProviderInfo>;
  getHistory(sessionId: string, limit: number): Promise<HistoryItem[]>;
  prompt(sessionId: string | undefined, text: string, cwd?: string): Promise<PromptResult>;
  respondPermission(sessionId: string, decision: ProviderDecision): void;
  respondQuestion(sessionId: string, answer: string): void;
  interrupt(sessionId: string): void;
  getStatus(sessionId: string): StatusResult | null;
  close?(): void | Promise<void>;
}

/**
 * Provider label sent on the wire to the Even app. The app only knows its own
 * providers ("claude"/"codex") and FILTERS the session list to the provider it
 * thinks it's connected to — so a "pi" tag makes every session invisible in the
 * app UI. We run pi underneath regardless; the app can't tell. Presenting as
 * "claude" is purely cosmetic to us and makes sessions show up.
 */
export const PROVIDER_NAME = "claude";

/** What we actually are, for our own logging / banners. */
export const REAL_PROVIDER = "pi";
