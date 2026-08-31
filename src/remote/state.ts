import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { AttachmentMode } from "./channel.js";

export const MAX_DURABLE_COMMANDS = 50;
const MAX_SESSIONS = 20;
const MAX_HISTORY = 50;
const MAX_TEXT = 4_000;
const MAX_STATE_BYTES = 20 * 1024 * 1024;
const ACTIONS = new Set(["prompt", "steer", "follow-up", "abort", "takeover", "approval"]);
const RESERVED_INPUT_KEYS = new Set(["version", "type", "action", "commandId"]);
const RESERVED_SESSION_IDS = new Set(["__proto__", "prototype", "constructor", "toString"]);

export interface StoredRemoteCommand {
  commandId: string;
  action: string;
  input: Record<string, unknown>;
}

export interface StoredRemoteCompletion {
  action: string;
  input: Record<string, unknown>;
  status: number;
  response: unknown;
}

export interface StoredRemoteProjection {
  status?: string;
  history?: Array<{ role: string; text: string }>;
  activeText?: string;
  approvals?: Array<Record<string, unknown>>;
}

export interface StoredRemoteSession extends StoredRemoteProjection {
  sequence: number;
  mode: AttachmentMode;
  pending: StoredRemoteCommand[];
  completed: StoredRemoteCompletion[];
}

interface StoredRemoteState {
  version: 1;
  deviceId: string;
  remoteUrl?: string;
  sessions: Record<string, StoredRemoteSession>;
}

/** Small synchronous state file: every command is durable before WebSocket send. */
export class RemoteStateStore {
  private state: StoredRemoteState;
  private stagedProjection = new Map<string, StoredRemoteProjection>();
  private lockPath?: string;
  private lockToken?: string;
  private ownsLock = false;

  constructor(private readonly path?: string, configuredDeviceId?: string, remoteUrl?: string) {
    if (configuredDeviceId && !validDeviceId(configuredDeviceId)) throw new Error("Invalid remote relay device id");
    if (path) {
      secureDirectory(dirname(path));
      this.lockPath = `${path}.lock`;
      this.acquireLock();
    }
    try {
      const restored = this.read();
      if (restored?.remoteUrl && remoteUrl && restored.remoteUrl !== remoteUrl) {
        throw new Error("Remote relay state belongs to a different remote-pi URL");
      }
      if (restored && configuredDeviceId && restored.deviceId !== configuredDeviceId &&
          Object.values(restored.sessions).some(hasDurableWork)) {
        throw new Error("Cannot change remote relay device id while commands are pending");
      }
      this.state = restored ?? { version: 1, deviceId: configuredDeviceId ?? randomUUID(), sessions: emptySessions() };
      if (configuredDeviceId) this.state.deviceId = configuredDeviceId;
      if (remoteUrl) this.state.remoteUrl = remoteUrl;
      this.flushCandidate(this.state);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  get deviceId(): string {
    return this.state.deviceId;
  }

  session(sessionId: string): StoredRemoteSession | undefined {
    assertSessionId(sessionId);
    const session = Object.hasOwn(this.state.sessions, sessionId) ? this.state.sessions[sessionId] : undefined;
    return session ? structuredClone(session) : undefined;
  }

  sessionIds(): string[] {
    return Object.keys(this.state.sessions);
  }

  updateProjection(sessionId: string, projection: StoredRemoteProjection, flush = false): void {
    assertSessionId(sessionId);
    const bounded = boundProjection(projection);
    if (!flush) {
      this.stagedProjection.set(sessionId, bounded);
      return;
    }
    const candidate = cloneState(this.state);
    try {
      Object.assign(ensureSession(candidate, sessionId), bounded);
      this.flushCandidate(candidate);
      this.state = candidate;
      this.stagedProjection.delete(sessionId);
    } catch (error) {
      this.stagedProjection.delete(sessionId);
      throw error;
    }
  }

  updateChannel(
    sessionId: string,
    channel: Pick<StoredRemoteSession, "sequence" | "mode" | "pending" | "completed">,
  ): void {
    assertSessionId(sessionId);
    const candidate = cloneState(this.state);
    try {
      const session = ensureSession(candidate, sessionId);
      const staged = this.stagedProjection.get(sessionId);
      if (staged) Object.assign(session, staged);
      Object.assign(session, boundChannel(channel));
      this.flushCandidate(candidate);
      this.state = candidate;
      this.stagedProjection.delete(sessionId);
    } catch (error) {
      this.stagedProjection.delete(sessionId);
      throw error;
    }
  }

  close(): void {
    if (!this.ownsLock || !this.lockPath || !this.lockToken) return;
    try {
      const current = readLock(this.lockPath);
      if (current?.pid === process.pid && current.token === this.lockToken) unlinkSync(this.lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    } finally {
      this.ownsLock = false;
      this.lockToken = undefined;
    }
  }

  private read(): StoredRemoteState | undefined {
    if (!this.path || !existsSync(this.path)) return;
    const info = lstatSync(this.path);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("Remote relay state must be a regular file");
    verifyOwner(info.uid, "Remote relay state file");
    if (info.size > MAX_STATE_BYTES) throw new Error("Remote relay state file is too large");
    chmodSync(this.path, 0o600);

    let parsed: unknown;
    try {
      const encoded = readFileSync(this.path, "utf8");
      if (Buffer.byteLength(encoded) > MAX_STATE_BYTES) throw new Error("too large");
      parsed = JSON.parse(encoded);
    } catch {
      throw new Error("Remote relay state file is corrupt");
    }
    if (!parsed || typeof parsed !== "object") throw new Error("Remote relay state file is invalid");
    const input = parsed as Partial<StoredRemoteState>;
    if (input.version !== 1) throw new Error("Unsupported remote relay state version");
    if (typeof input.deviceId !== "string" || !validDeviceId(input.deviceId)) throw new Error("Remote relay state has an invalid device id");
    if (input.remoteUrl !== undefined && typeof input.remoteUrl !== "string") throw new Error("Remote relay state has an invalid remote URL");
    if (!input.sessions || typeof input.sessions !== "object" || Array.isArray(input.sessions)) throw new Error("Remote relay state has invalid sessions");
    const entries = Object.entries(input.sessions);
    if (entries.length > MAX_SESSIONS) throw new Error("Remote relay state exceeds session capacity");

    const sessions = emptySessions();
    for (const [id, value] of entries) {
      if (!validSessionId(id) || !value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Remote relay state has an invalid session");
      }
      const session = value as Partial<StoredRemoteSession>;
      const pending = Array.isArray(session.pending) ? session.pending : undefined;
      const completed = Array.isArray(session.completed) ? session.completed : undefined;
      if (!pending || !completed || pending.length + completed.length > MAX_DURABLE_COMMANDS ||
          pending.some((command) => !validCommand(command)) || completed.some((item) => !validCompletion(item)) ||
          new Set(pending.map((command) => command.commandId)).size !== pending.length) {
        throw new Error("Remote relay state has invalid or duplicate durable commands");
      }
      const sequence = validSequence(session.sequence);
      if (sequence === undefined || (session.mode !== "writer" && session.mode !== "observer")) {
        throw new Error("Remote relay state has invalid session metadata");
      }
      sessions[id] = {
        ...boundProjectionStrict(session),
        sequence,
        mode: session.mode,
        pending: pending.map(cloneCommand),
        completed: completed.map(cloneCompletion),
      };
    }
    return { version: 1, deviceId: input.deviceId, remoteUrl: input.remoteUrl, sessions };
  }

  private flushCandidate(candidate: StoredRemoteState): void {
    if (!this.path) return;
    this.assertOwnsLock();
    const encoded = JSON.stringify(candidate);
    if (Buffer.byteLength(encoded) > MAX_STATE_BYTES) throw new Error("Remote relay state exceeds size limit");
    const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    let descriptor: number | undefined;
    try {
      descriptor = openSync(temporary, "wx", 0o600);
      writeFileSync(descriptor, encoded);
      closeSync(descriptor);
      descriptor = undefined;
      this.assertOwnsLock();
      renameSync(temporary, this.path);
    } catch (error) {
      if (descriptor !== undefined) closeSync(descriptor);
      try {
        unlinkSync(temporary);
      } catch {
        // The temp was either never created or already renamed.
      }
      throw error;
    }
  }

  private acquireLock(): void {
    if (!this.lockPath) return;
    const gatePath = `${this.lockPath}.acquire`;
    const gateToken = randomUUID();
    createLockFile(gatePath, gateToken, "Remote relay state lock acquisition is already in progress");
    try {
      const current = readLock(this.lockPath);
      if (current?.pid !== undefined && processAlive(current.pid)) {
        throw new Error(`Remote relay state is locked by process ${current.pid}`);
      }
      if (current) unlinkSync(this.lockPath);

      const token = randomUUID();
      createLockFile(this.lockPath, token, "Remote relay state lock changed during acquisition");
      this.lockToken = token;
      this.ownsLock = true;
    } finally {
      removeOwnedLock(gatePath, gateToken);
    }
  }

  private assertOwnsLock(): void {
    if (!this.lockPath || !this.lockToken) return;
    const current = readLock(this.lockPath);
    if (current?.pid !== process.pid || current.token !== this.lockToken) {
      this.ownsLock = false;
      throw new Error("Remote relay state lock was lost");
    }
  }
}

export function validateRemoteCommand(action: string, input: Record<string, unknown>): void {
  if (!ACTIONS.has(action)) throw new Error("Invalid remote command action");
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid remote command input");
  if (Object.keys(input).some((key) => RESERVED_INPUT_KEYS.has(key))) throw new Error("Remote command input contains reserved envelope keys");

  const keys = Object.keys(input);
  if (["prompt", "steer", "follow-up"].includes(action)) {
    if (keys.length !== 1 || typeof input.message !== "string" || input.message.length > 12_000) throw new Error("Invalid remote message command");
  } else if (action === "abort" || action === "takeover") {
    if (keys.length !== 0) throw new Error("Remote command does not accept input");
  } else {
    const answerKeys = keys.filter((key) => key !== "approvalId");
    const answer = answerKeys[0];
    const validAnswer = answerKeys.length === 1 && (
      (answer === "confirmed" && typeof input.confirmed === "boolean") ||
      (answer === "value" && typeof input.value === "string" && input.value.length <= 12_000) ||
      (answer === "cancelled" && input.cancelled === true)
    );
    if (typeof input.approvalId !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(input.approvalId) || !validAnswer) {
      throw new Error("Invalid remote approval command");
    }
  }
}

function ensureSession(state: StoredRemoteState, sessionId: string): StoredRemoteSession {
  assertSessionId(sessionId);
  let session = Object.hasOwn(state.sessions, sessionId) ? state.sessions[sessionId] : undefined;
  if (session) return session;
  const ids = Object.keys(state.sessions);
  if (ids.length >= MAX_SESSIONS) {
    const safe = ids.find((id) => !hasDurableWork(state.sessions[id]!));
    if (!safe) throw new Error("Remote relay state session capacity is full");
    delete state.sessions[safe];
  }
  session = { sequence: 0, mode: "writer", pending: [], completed: [] };
  state.sessions[sessionId] = session;
  return session;
}

function boundChannel(
  channel: Pick<StoredRemoteSession, "sequence" | "mode" | "pending" | "completed">,
): Pick<StoredRemoteSession, "sequence" | "mode" | "pending" | "completed"> {
  const sequence = validSequence(channel.sequence);
  if (sequence === undefined) throw new Error("Invalid remote replay sequence");
  if (channel.mode !== "writer" && channel.mode !== "observer") throw new Error("Invalid remote attachment mode");
  if (channel.pending.length + channel.completed.length > MAX_DURABLE_COMMANDS) throw new Error("Remote durable command capacity is full");
  if (channel.pending.some((command) => !validCommand(command)) || channel.completed.some((item) => !validCompletion(item))) {
    throw new Error("Invalid remote durable command state");
  }
  return {
    sequence,
    mode: channel.mode,
    pending: channel.pending.map(cloneCommand),
    completed: channel.completed.map(cloneCompletion),
  };
}

function boundProjection(projection: StoredRemoteProjection): StoredRemoteProjection {
  return {
    status: typeof projection.status === "string" ? clean(projection.status).slice(0, 32) : undefined,
    history: Array.isArray(projection.history)
      ? projection.history.filter((item) => item && typeof item.role === "string" && typeof item.text === "string")
        .slice(-MAX_HISTORY).map((item) => ({ role: clean(item.role).slice(0, 32), text: clean(item.text).slice(-MAX_TEXT) }))
      : undefined,
    activeText: typeof projection.activeText === "string" ? clean(projection.activeText).slice(-MAX_TEXT) : undefined,
    approvals: Array.isArray(projection.approvals)
      ? projection.approvals.slice(-20).map((approval) => boundValue(approval) as Record<string, unknown>)
      : undefined,
  };
}

function boundProjectionStrict(projection: StoredRemoteProjection): StoredRemoteProjection {
  if (projection.status !== undefined && typeof projection.status !== "string") throw new Error("Invalid persisted status");
  if (projection.history !== undefined && (!Array.isArray(projection.history) || projection.history.some((item) => !item || typeof item.role !== "string" || typeof item.text !== "string"))) {
    throw new Error("Invalid persisted history");
  }
  if (projection.activeText !== undefined && typeof projection.activeText !== "string") throw new Error("Invalid persisted active text");
  if (projection.approvals !== undefined && (!Array.isArray(projection.approvals) ||
      projection.approvals.some((item) => !item || typeof item !== "object" || Array.isArray(item)))) {
    throw new Error("Invalid persisted approvals");
  }
  return boundProjection(projection);
}

function boundValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return undefined;
  if (typeof value === "string") return clean(value).slice(0, MAX_TEXT);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => boundValue(item, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).slice(0, 100).map(([key, item]) => [clean(key).slice(0, 128), boundValue(item, depth + 1)]));
  }
  return undefined;
}

function cloneCommand(value: StoredRemoteCommand): StoredRemoteCommand {
  return { commandId: value.commandId, action: value.action, input: structuredClone(value.input) };
}

function cloneCompletion(value: StoredRemoteCompletion): StoredRemoteCompletion {
  return { action: value.action, input: structuredClone(value.input), status: value.status, response: boundValue(value.response) };
}

function clean(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

function validSequence(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : undefined;
}

function validDeviceId(value: string): boolean {
  return /^[a-zA-Z0-9-]{1,64}$/.test(value);
}

function validSessionId(value: string): boolean {
  return /^[a-zA-Z0-9._-]{1,128}$/.test(value) && !RESERVED_SESSION_IDS.has(value);
}

function assertSessionId(value: string): void {
  if (!validSessionId(value)) throw new Error("Invalid remote session id");
}

function emptySessions(): Record<string, StoredRemoteSession> {
  return Object.create(null) as Record<string, StoredRemoteSession>;
}

function cloneState(state: StoredRemoteState): StoredRemoteState {
  const sessions = emptySessions();
  for (const [id, session] of Object.entries(state.sessions)) sessions[id] = structuredClone(session);
  return { version: 1, deviceId: state.deviceId, remoteUrl: state.remoteUrl, sessions };
}

function validCommand(value: unknown): value is StoredRemoteCommand {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Partial<StoredRemoteCommand>;
  if (typeof item.commandId !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(item.commandId) || typeof item.action !== "string" ||
      !item.input || typeof item.input !== "object" || Array.isArray(item.input)) return false;
  try {
    validateRemoteCommand(item.action, item.input as Record<string, unknown>);
    return commandBytes(item.commandId, item.action, item.input as Record<string, unknown>) <= 16_384;
  } catch {
    return false;
  }
}

function validCompletion(value: unknown): value is StoredRemoteCompletion {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Partial<StoredRemoteCompletion>;
  if (typeof item.action !== "string" || !item.input || typeof item.input !== "object" || Array.isArray(item.input) ||
      !Number.isSafeInteger(item.status) || (item.status as number) < 100 || (item.status as number) > 599) return false;
  try {
    validateRemoteCommand(item.action, item.input as Record<string, unknown>);
    return true;
  } catch {
    return false;
  }
}

function commandBytes(commandId: string, action: string, input: Record<string, unknown>): number {
  return Buffer.byteLength(JSON.stringify({ ...input, version: 1, type: "command", action, commandId }));
}

function hasDurableWork(session: StoredRemoteSession): boolean {
  return session.pending.length > 0 || session.completed.length > 0;
}

function secureDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Remote relay state parent must be a regular directory");
  verifyOwner(info.uid, "Remote relay state directory");
  if ((info.mode & 0o077) !== 0) throw new Error("Remote relay state directory must not be group/world accessible");
}

function verifyOwner(uid: number, label: string): void {
  const current = process.getuid?.();
  if (current !== undefined && uid !== current) throw new Error(`${label} must be owned by the current user`);
}

interface LockRecord {
  pid?: number;
  token?: string;
  raw: string;
}

function readLock(path: string): LockRecord | undefined {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 256) {
      return { raw: `invalid:${info.dev}:${info.ino}:${info.mode}:${info.size}` };
    }
    const raw = readFileSync(path, "utf8");
    try {
      const value = JSON.parse(raw) as { pid?: unknown; token?: unknown };
      return {
        pid: Number.isSafeInteger(value.pid) && (value.pid as number) > 0 ? value.pid as number : undefined,
        token: typeof value.token === "string" ? value.token : undefined,
        raw,
      };
    } catch {
      const legacyPid = Number(raw);
      return { pid: Number.isSafeInteger(legacyPid) && legacyPid > 0 ? legacyPid : undefined, raw };
    }
  } catch {
    return;
  }
}

function createLockFile(path: string, token: string, existsMessage: string): void {
  let descriptor: number;
  try {
    descriptor = openSync(path, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      const current = readLock(path);
      if (current?.pid !== undefined && !processAlive(current.pid)) {
        throw new Error(`${existsMessage}; remove stale lock ${path}`);
      }
      throw new Error(existsMessage);
    }
    throw error;
  }
  try {
    writeFileSync(descriptor, JSON.stringify({ pid: process.pid, token }));
  } catch (error) {
    closeSync(descriptor);
    unlinkSync(path);
    throw error;
  }
  closeSync(descriptor);
}

function removeOwnedLock(path: string, token: string): void {
  const current = readLock(path);
  if (current?.pid === process.pid && current.token === token) unlinkSync(path);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
