// JSON shapes for pi's RPC mode (`pi --mode rpc`).
// Source of truth: pi-coding-agent/docs/rpc.md. Only the fields this provider
// actually reads/writes are typed; everything else is passed through.

// ── Commands (we → pi, stdin) ───────────────────────────────────────────────

export type StreamingBehavior = "steer" | "followUp";

export interface PromptCommand {
  id?: string;
  type: "prompt";
  message: string;
  streamingBehavior?: StreamingBehavior;
  images?: ImageContent[];
}

export interface AbortCommand {
  id?: string;
  type: "abort";
}

/**
 * Remove queued steering/follow-up messages; response data carries their text.
 * pi docs: "abort continues queued messages when they remain in the session" —
 * so a real cancel sends clear_queue BEFORE abort.
 */
export interface ClearQueueCommand {
  id?: string;
  type: "clear_queue";
}

export interface GetStateCommand {
  id?: string;
  type: "get_state";
}

export interface ExtensionUiResponse {
  type: "extension_ui_response";
  id: string;
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
}

export interface SetModelCommand {
  id?: string;
  type: "set_model";
  provider: string;
  modelId: string;
}

export interface GetAvailableModelsCommand {
  id?: string;
  type: "get_available_models";
}

export type RpcCommand =
  | PromptCommand
  | AbortCommand
  | ClearQueueCommand
  | GetStateCommand
  | SetModelCommand
  | GetAvailableModelsCommand
  | ExtensionUiResponse
  | { id?: string; type: string; [k: string]: unknown };

/** A pi Model object (only the fields we read). */
export interface RpcModel {
  provider?: string;
  id?: string;
  name?: string;
}

export interface ImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

// ── Responses (pi → we, stdout) ─────────────────────────────────────────────

export interface RpcResponse {
  type: "response";
  command: string;
  success: boolean;
  id?: string;
  error?: string;
  data?: unknown;
}

// ── Events (pi → we, stdout) ────────────────────────────────────────────────

export interface AssistantMessageEvent {
  type:
    | "start"
    | "text_start"
    | "text_delta"
    | "text_end"
    | "thinking_start"
    | "thinking_delta"
    | "thinking_end"
    | "toolcall_start"
    | "toolcall_delta"
    | "toolcall_end"
    | "done"
    | "error";
  contentIndex?: number;
  delta?: string;
  content?: string;
  reason?: string;
  toolCall?: { id?: string; name?: string; arguments?: unknown };
  partial?: unknown;
}

export interface MessageUpdateEvent {
  type: "message_update";
  message?: unknown;
  assistantMessageEvent: AssistantMessageEvent;
}

export interface ToolExecutionStartEvent {
  type: "tool_execution_start";
  toolCallId: string;
  toolName: string;
  args?: Record<string, unknown>;
}

export interface ToolExecutionUpdateEvent {
  type: "tool_execution_update";
  toolCallId: string;
  toolName: string;
  args?: Record<string, unknown>;
  partialResult?: { content?: Array<{ type: string; text?: string }> };
}

export interface ToolExecutionEndEvent {
  type: "tool_execution_end";
  toolCallId: string;
  toolName: string;
  result?: { content?: Array<{ type: string; text?: string }> };
  isError?: boolean;
}

export interface AgentLifecycleEvent {
  type: "agent_start" | "agent_end" | "turn_start" | "turn_end" | "message_start" | "message_end";
  messages?: unknown[];
  message?: unknown;
  toolResults?: unknown[];
}

export interface QueueUpdateEvent {
  type: "queue_update";
  steering?: string[];
  followUp?: string[];
}

export interface ErrorEvent {
  type: "error" | "extension_error";
  error?: string;
  message?: string;
}

// Extension UI request (the approval / ask_user sub-protocol).
export interface ExtensionUiRequest {
  type: "extension_ui_request";
  id: string;
  method:
    | "select"
    | "confirm"
    | "input"
    | "editor"
    | "notify"
    | "setStatus"
    | "setWidget"
    | "setTitle"
    | "set_editor_text";
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  timeout?: number;
  notifyType?: "info" | "warning" | "error";
  [k: string]: unknown;
}

export type RpcInbound =
  | RpcResponse
  | MessageUpdateEvent
  | ToolExecutionStartEvent
  | ToolExecutionUpdateEvent
  | ToolExecutionEndEvent
  | AgentLifecycleEvent
  | QueueUpdateEvent
  | ErrorEvent
  | ExtensionUiRequest
  | { type: string; [k: string]: unknown };

// The set of dialog methods that require a response.
export const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
