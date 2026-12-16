import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { PiSession } from "./session.js";
import { listSessionFiles, readHistory, readRecentModel, readSessionCwd } from "./session-files.js";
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

const execFileAsync = promisify(execFile);

export interface PiProviderConfig {
  /** Path to the pi binary. Default "pi". */
  bin?: string;
  /** Default model pattern. */
  model?: string;
  /** Default cwd for new sessions. */
  cwd?: string;
  /** pi agent dir (for session-file reads). Default ~/.pi/agent. */
  agentDir?: string;
  /**
   * List resumable sessions from ALL cwds, not just `cwd`. Resuming one spawns
   * pi in that session's own directory. Default false (scope to `cwd`).
   */
  allCwds?: boolean;
  /**
   * How a queued steer is surfaced on the glasses: a tappable Keep/Cancel
   * question (default) or a notification telling the user to say "cancel".
   * Fallback if the Even app won't render questions mid-stream.
   */
  queueAffordance?: "question" | "notification";
}

/**
 * Factory matching even-terminal's `createXProvider(emit)` convention.
 * Returns the 9-method EvenProvider the routes layer consumes.
 */
export function createPiProvider(emit: Emit, config: PiProviderConfig = {}): EvenProvider {
  const bin = config.bin ?? "pi";
  // Live sessions keyed by pi sessionId. New sessions are tracked once their id resolves.
  const sessions = new Map<string, PiSession>();
  // Sessions started this run but whose id is not yet known.
  const unkeyed = new Set<PiSession>();

  function track(session: PiSession): void {
    if (session.sessionId) {
      sessions.set(session.sessionId, session);
      unkeyed.delete(session);
    } else {
      unkeyed.add(session);
    }
  }

  async function prompt(sessionId: string | undefined, text: string, cwd?: string): Promise<PromptResult> {
    let session = sessionId ? sessions.get(sessionId) : undefined;

    if (!session) {
      // When resuming, spawn pi in the session's ORIGINAL cwd (it may live in a
      // different project dir than our default) so file ops resolve correctly.
      const resumeCwd = sessionId ? readSessionCwd(sessionId, config.agentDir) : null;
      session = new PiSession(emit, {
        bin,
        cwd: cwd ?? resumeCwd ?? config.cwd,
        model: config.model,
        resume: sessionId,
        queueAffordance: config.queueAffordance,
      });
      await session.start();
      track(session);
    }

    if (session.awaitingQuestion) {
      // pi is blocked on an ask_user / freeform input dialog. The Even app's
      // question UI can't enter free text (option-tap only), so a normal prompt
      // typed/dictated into the chat box IS the freeform answer — route it to
      // the pending question instead of starting a new turn.
      session.respondQuestion(text);
    } else if (session.busy) {
      await session.steer(text);
    } else {
      session.run(text).catch((err) => console.error(`[pi-provider] run failed: ${err.message}`));
    }

    // Re-key now that the id may be known.
    track(session);
    return { sessionId: session.sessionId ?? "", provider: PROVIDER_NAME };
  }

  function respondPermission(sessionId: string, decision: ProviderDecision): void {
    sessions.get(sessionId)?.respondPermission(decision);
  }

  function respondQuestion(sessionId: string, answer: string): void {
    sessions.get(sessionId)?.respondQuestion(answer);
  }

  function interrupt(sessionId: string): void {
    sessions.get(sessionId)?.interrupt();
  }

  function getStatus(sessionId: string): StatusResult | null {
    const session = sessions.get(sessionId);
    if (!session) return null;
    return { state: session.status, provider: PROVIDER_NAME };
  }

  async function getSessionStatus(sessionId: string): Promise<SessionState> {
    const session = sessions.get(sessionId);
    if (session) return session.status;
    // Not live in this process — a persisted session resumes as idle.
    return "idle";
  }

  async function listSessions(limit: number, cwd?: string): Promise<SessionSummary[]> {
    // Persisted resumable sessions from disk. With allCwds, scan every project
    // dir (pass undefined → listSessionFiles spans all cwds); otherwise scope
    // to the requested/configured cwd.
    const scope = config.allCwds ? undefined : (cwd ?? config.cwd);
    const fromDisk = listSessionFiles(limit, scope, config.agentDir);
    // …overlaid with live status for any currently in this process.
    const out = fromDisk.map((s) => {
      const live = sessions.get(s.id);
      return live ? { ...s, status: live.status } : s;
    });
    // Include live sessions not yet flushed to disk / not matched above.
    for (const [id, s] of sessions) {
      if (!out.some((o) => o.id === id)) {
        out.unshift({
          id,
          title: "",
          timestamp: new Date().toISOString(),
          cwd: config.cwd ?? "",
          provider: PROVIDER_NAME,
          status: s.status,
        });
      }
    }
    return out.slice(0, limit);
  }

  async function getInfo(): Promise<ProviderInfo> {
    let version = "Unknown";
    try {
      const { stdout } = await execFileAsync(bin, ["--version"], { timeout: 3000 });
      version = stdout.trim();
    } catch {
      /* pi not on PATH or no --version */
    }
    let model = config.model ?? "";
    if (!model) {
      try {
        model = readRecentModel(config.cwd, config.agentDir);
      } catch {
        /* ignore */
      }
    }
    return {
      account: {},
      model: model || "Unknown",
      version,
      provider: PROVIDER_NAME,
    };
  }

  async function getHistory(sessionId: string, limit: number): Promise<HistoryItem[]> {
    return readHistory(sessionId, limit, config.agentDir);
  }

  return {
    listSessions,
    getSessionStatus,
    getInfo,
    getHistory,
    prompt,
    respondPermission,
    respondQuestion,
    interrupt,
    getStatus,
  };
}
