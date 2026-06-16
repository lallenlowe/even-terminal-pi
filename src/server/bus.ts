import type { ServerResponse } from "node:http";
import type { EvenMessage } from "../even/events.js";

// Per-session message ring buffer + SSE client registry.
// Mirrors even-terminal's routes/events.js so the Even app's replay/heartbeat
// expectations are met exactly.

const MAX_MESSAGES_PER_SESSION = 500;

interface SessionBuffer {
  messages: Array<{ id: number; msg: EvenMessage }>;
  clients: Set<ServerResponse>;
  nextId: number;
}

const sessions = new Map<string, SessionBuffer>();

function getBuf(sessionId: string): SessionBuffer {
  let s = sessions.get(sessionId);
  if (!s) {
    s = { messages: [], clients: new Set(), nextId: 1 };
    sessions.set(sessionId, s);
  }
  return s;
}

export function pushMessage(sessionId: string, msg: EvenMessage): number {
  const s = getBuf(sessionId);
  const id = s.nextId++;
  s.messages.push({ id, msg });
  if (s.messages.length > MAX_MESSAGES_PER_SESSION) s.messages.shift();
  return id;
}

export function getMessages(sessionId: string, after: number): Array<{ id: number } & EvenMessage> {
  const s = sessions.get(sessionId);
  if (!s) return [];
  return s.messages.filter((m) => m.id > after).map((m) => ({ id: m.id, ...m.msg }));
}

export function broadcast(sessionId: string, msg: EvenMessage, id: number): void {
  const s = sessions.get(sessionId);
  if (!s || s.clients.size === 0) return;
  const data = JSON.stringify(msg);
  for (const res of [...s.clients]) {
    try {
      res.write(`id: ${id}\ndata: ${data}\n\n`);
    } catch {
      s.clients.delete(res);
    }
  }
}

/** The emit() the provider is constructed with: buffer + broadcast. */
export function emit(sessionId: string, msg: EvenMessage): void {
  if (!sessionId) return;
  const id = pushMessage(sessionId, msg);
  broadcast(sessionId, msg, id);
}

export function addClient(sessionId: string, res: ServerResponse, needReplay: boolean): () => void {
  const s = getBuf(sessionId);
  if (needReplay) {
    for (const entry of s.messages) {
      res.write(`id: ${entry.id}\ndata: ${JSON.stringify(entry.msg)}\n\n`);
    }
  }
  s.clients.add(res);
  return () => s.clients.delete(res);
}

export function bufferedMessageCount(sessionId: string): number {
  return sessions.get(sessionId)?.messages.length ?? 0;
}
