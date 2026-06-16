// Compact one-line summaries of pi tool calls for the G2's tiny canvas.
// Mirrors the role of even-terminal's summarizeClaudeToolCall, adapted to pi's
// builtin tool names (read, edit, write, bash, grep, glob, ...).

function base(p: unknown): string {
  if (typeof p !== "string") return "";
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

function trunc(s: unknown, max: number): string {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max) + "…" : t;
}

export function summarizePiToolCall(name: string, input: Record<string, unknown>): string {
  switch (name) {
    case "read":
      return `read ${base(input.path)}`;
    case "write":
      return `write ${base(input.path)}`;
    case "edit":
      return `edit ${base(input.path)}`;
    case "bash":
      return `$ ${trunc(input.command, 60)}`;
    case "grep":
      return `grep ${trunc(input.pattern, 40)}`;
    case "glob":
      return `glob ${trunc(input.pattern ?? input.glob, 40)}`;
    case "ls":
      return `ls ${base(input.path) || "."}`;
    case "ask_user":
      return `ask: ${trunc(input.question, 50)}`;
    case "subagent":
      return `subagent ${trunc(input.agent, 30)}`;
    default: {
      // Generic: tool name + first informative arg.
      const key = ["path", "command", "pattern", "query", "url", "text"].find((k) => input[k]);
      return key ? `${name} ${trunc(input[key], 50)}` : name;
    }
  }
}
