// Read pi session files for resume/history without spawning pi.
//
// Layout (pi-coding-agent/docs/session-format.md):
//   ~/.pi/agent/sessions/--<cwd with / as ->--/<ISO-ts>_<uuid>.jsonl
// Header line:  {"type":"session","version":3,"id":...,"timestamp":...,"cwd":...}
// Entries:      {"type":"message","timestamp":...,"message":{role,content,usage,...}}
// Name:         {"type":"session_info","name":"..."}

import { readFileSync, readdirSync, statSync, existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { HistoryItem, SessionSummary } from "./events.js";
import { PROVIDER_NAME } from "./events.js";

export function sessionsRoot(agentDir?: string): string {
  return join(agentDir ?? join(homedir(), ".pi", "agent"), "sessions");
}

/**
 * Encode a cwd to pi's session subdir form. pi resolves the real path (so on
 * macOS /tmp → /private/tmp), strips the leading slash, replaces remaining `/`
 * with `-`, and wraps in `--…--`. Example:
 *   /Users/jane/project      → --Users-jane-project--
 *   /tmp/etpi-glasses-test   → --private-tmp-etpi-glasses-test--
 */
export function encodeCwdDir(cwd: string): string {
  let real = cwd;
  try {
    real = realpathSync(cwd);
  } catch {
    // path may not exist (e.g. tests); fall back to the given cwd
  }
  const stripped = real.replace(/^\/+/, "").replace(/\/+$/, "");
  return `--${stripped.replace(/\//g, "-")}--`;
}

interface HeaderLine {
  type: "session";
  id?: string;
  timestamp?: string;
  cwd?: string;
}

interface MessageLine {
  type: "message";
  timestamp?: string;
  message?: {
    role?: string;
    content?: unknown;
    usage?: { totalTokens?: number; cost?: { total?: number } };
  };
}

interface SessionInfoLine {
  type: "session_info";
  name?: string;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b): b is { type: string; text?: string } => !!b && typeof b === "object" && (b as { type?: string }).type === "text")
      .map((b) => b.text ?? "")
      .join("\n")
      .trim();
  }
  return "";
}

interface ParsedSession {
  id: string;
  file: string;
  cwd: string;
  timestamp: string; // last-modified ISO
  name: string; // display name or first user prompt
  firstPrompt: string;
}

/** Read just enough of a session file to summarize it (header + name + first prompt). */
function readSummary(file: string): ParsedSession | null {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const lines = raw.split("\n");
  let id = "";
  let cwd = "";
  let name = "";
  let firstPrompt = "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry: HeaderLine | MessageLine | SessionInfoLine | { type?: string };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type === "session") {
      id = (entry as HeaderLine).id ?? "";
      cwd = (entry as HeaderLine).cwd ?? "";
    } else if (entry.type === "session_info") {
      const n = (entry as SessionInfoLine).name;
      if (n) name = n;
    } else if (entry.type === "message" && !firstPrompt) {
      const m = (entry as MessageLine).message;
      if (m?.role === "user") {
        firstPrompt = textOf(m.content).slice(0, 80);
      }
    }
    if (id && name && firstPrompt) break; // got everything cheap
  }
  if (!id) return null;
  let mtime = new Date();
  try {
    mtime = statSync(file).mtime;
  } catch {
    /* keep now */
  }
  return {
    id,
    file,
    cwd,
    timestamp: mtime.toISOString(),
    name: name || firstPrompt || "",
    firstPrompt,
  };
}

/** List resumable sessions, newest first. If cwd is given, scan only that dir. */
export function listSessionFiles(limit: number, cwd?: string, agentDir?: string): SessionSummary[] {
  const root = sessionsRoot(agentDir);
  if (!existsSync(root)) return [];

  const dirs: string[] = [];
  if (cwd) {
    const d = join(root, encodeCwdDir(cwd));
    if (existsSync(d)) dirs.push(d);
  } else {
    for (const name of readdirSync(root)) {
      const p = join(root, name);
      try {
        if (statSync(p).isDirectory()) dirs.push(p);
      } catch {
        /* skip */
      }
    }
  }

  const files: Array<{ path: string; mtimeMs: number }> = [];
  for (const dir of dirs) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      if (!n.endsWith(".jsonl")) continue;
      const p = join(dir, n);
      try {
        files.push({ path: p, mtimeMs: statSync(p).mtimeMs });
      } catch {
        /* skip */
      }
    }
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const out: SessionSummary[] = [];
  for (const f of files) {
    if (out.length >= limit) break;
    const s = readSummary(f.path);
    if (!s) continue;
    out.push({
      id: s.id,
      title: s.name.slice(0, 64),
      timestamp: s.timestamp,
      cwd: s.cwd,
      provider: PROVIDER_NAME,
      status: null,
    });
  }
  return out;
}

/** Find a session file by id (scan all cwd dirs). */
export function findSessionFile(sessionId: string, agentDir?: string): string | null {
  const root = sessionsRoot(agentDir);
  if (!existsSync(root)) return null;
  for (const dirName of readdirSync(root)) {
    const dir = join(root, dirName);
    let names: string[];
    try {
      if (!statSync(dir).isDirectory()) continue;
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      if (n.endsWith(`_${sessionId}.jsonl`) || n === `${sessionId}.jsonl`) {
        return join(dir, n);
      }
    }
  }
  return null;
}

/** The cwd a session was created in (from its header line), or null. */
export function readSessionCwd(sessionId: string, agentDir?: string): string | null {
  const file = findSessionFile(sessionId, agentDir);
  if (!file) return null;
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as HeaderLine | { type?: string };
      if (entry.type === "session") return (entry as HeaderLine).cwd ?? null;
    } catch {
      /* skip */
    }
  }
  return null;
}

/** Read user/assistant text turns from a session file (latest `limit`). */
export function readHistory(sessionId: string, limit: number, agentDir?: string): HistoryItem[] {
  const file = findSessionFile(sessionId, agentDir);
  if (!file) return [];
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const items: HistoryItem[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let entry: MessageLine | { type?: string };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type !== "message") continue;
    const m = (entry as MessageLine).message;
    if (!m || (m.role !== "user" && m.role !== "assistant")) continue;
    const text = textOf(m.content);
    if (text) items.push({ role: m.role, text });
  }
  return items.slice(-limit);
}

/** Best-effort: the model id used most recently across sessions. */
export function readRecentModel(cwd?: string, agentDir?: string): string {
  const sessions = listSessionFiles(3, cwd, agentDir);
  for (const s of sessions) {
    const file = findSessionFile(s.id, agentDir);
    if (!file) continue;
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    // Scan from the end for the last assistant message with a model.
    const lines = raw.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line || !line.includes('"role":"assistant"')) continue;
      try {
        const e = JSON.parse(line) as MessageLine & { message?: { model?: string } };
        const model = e.message?.model;
        if (model) return model;
      } catch {
        /* skip */
      }
    }
  }
  return "";
}

/** Sum total tokens + cost across all assistant messages in a session file. */
export function readUsageTotals(sessionId: string, agentDir?: string): { totalTokens: number; costUsd: number } {
  const file = findSessionFile(sessionId, agentDir);
  if (!file) return { totalTokens: 0, costUsd: 0 };
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return { totalTokens: 0, costUsd: 0 };
  }
  let totalTokens = 0;
  let costUsd = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let entry: MessageLine | { type?: string };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type !== "message") continue;
    const u = (entry as MessageLine).message?.usage;
    if (!u) continue;
    totalTokens += u.totalTokens ?? 0;
    costUsd += u.cost?.total ?? 0;
  }
  return { totalTokens, costUsd };
}
