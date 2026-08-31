import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import WebSocket from "ws";
import {
  MAX_DURABLE_COMMANDS,
  validateRemoteCommand,
  type StoredRemoteCommand,
  type StoredRemoteCompletion,
} from "./state.js";

export type AttachmentMode = "writer" | "observer";

export interface RemoteEnvelope {
  version: 1;
  type: string;
  [key: string]: unknown;
}

export interface RemoteCommandError extends Error {
  status: number;
  response: unknown;
}

export interface RemoteChannelState {
  sequence: number;
  mode: AttachmentMode;
  pending: StoredRemoteCommand[];
  completed: StoredRemoteCompletion[];
}

export interface RemotePiChannelOptions {
  baseUrl: string;
  token: string;
  sessionId: string;
  deviceId: string;
  mode?: AttachmentMode;
  reconnectDelayMs?: number;
  initialState?: Partial<RemoteChannelState>;
  onStateChange?(state: RemoteChannelState): void;
  onSnapshot(envelope: RemoteEnvelope): void;
  onEvent(event: Record<string, unknown>): void;
  onMode?(mode: AttachmentMode): void;
  onError?(error: Error): void;
}

interface Waiter {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

interface PendingCommand extends StoredRemoteCommand {
  encoded: string;
  orphaned: boolean;
  waiters: Waiter[];
}

/** One resumable remote-pi v1 attachment. Canonical state remains remote. */
export class RemotePiChannel {
  private readonly baseUrl: string;
  private readonly pending = new Map<string, PendingCommand>();
  private completed: StoredRemoteCompletion[];
  private socket?: WebSocket;
  private sequence: number;
  private mode: AttachmentMode;
  private stopped = false;
  private connected = false;
  private recovering = false;
  private handlingSnapshot = false;
  private reconnectTimer?: NodeJS.Timeout;
  private generation = 0;
  private initialResolve!: () => void;
  private initialReject!: (error: Error) => void;
  private initialSettled = false;
  readonly ready: Promise<void>;

  constructor(private readonly options: RemotePiChannelOptions) {
    this.baseUrl = safeRemoteBaseUrl(options.baseUrl);
    const initialSequence = options.initialState?.sequence ?? 0;
    if (!validSequence(initialSequence)) throw new Error("Invalid initial replay sequence");
    this.sequence = initialSequence;
    this.mode = options.initialState?.mode === "observer" ? "observer" : (options.mode ?? "writer");
    this.completed = [...(options.initialState?.completed ?? [])];
    if ((options.initialState?.pending?.length ?? 0) + this.completed.length > MAX_DURABLE_COMMANDS) {
      throw new Error("Remote durable command capacity is full");
    }
    for (const completion of this.completed) {
      validateRemoteCommand(completion.action, completion.input);
      if (!validStatus(completion.status)) throw new Error("Invalid persisted remote completion");
    }
    for (const command of options.initialState?.pending ?? []) {
      if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(command.commandId) || this.pending.has(command.commandId)) {
        throw new Error("Invalid or duplicate persisted remote command id");
      }
      validateRemoteCommand(command.action, command.input);
      const encoded = encodeCommand(command.commandId, command.action, command.input);
      if (Buffer.byteLength(encoded) > 16_384) throw new Error("Persisted remote command exceeds protocol limit");
      this.pending.set(command.commandId, { ...command, encoded, orphaned: true, waiters: [] });
    }
    this.ready = new Promise<void>((resolve, reject) => {
      this.initialResolve = resolve;
      this.initialReject = reject;
    });
    this.persist();
    void this.connect();
  }

  get cursor(): number {
    return this.sequence;
  }

  send(action: string, input: Record<string, unknown> = {}): Promise<unknown> {
    if (this.recovering && !this.handlingSnapshot) return Promise.reject(new Error("Remote channel is recovering a snapshot"));
    try {
      validateRemoteCommand(action, input);
    } catch (error) {
      return Promise.reject(error);
    }

    const pending = [...this.pending.values()].find((command) => command.orphaned && semanticMatch(command, { action, input }));
    if (pending) {
      pending.orphaned = false;
      return new Promise((resolve, reject) => pending.waiters.push({ resolve, reject }));
    }

    const completedIndex = this.completed.findIndex((item) => semanticMatch(item, { action, input }));
    if (completedIndex >= 0) {
      const [completed] = this.completed.splice(completedIndex, 1);
      try {
        this.persist();
      } catch (error) {
        this.completed.splice(completedIndex, 0, completed!);
        return Promise.reject(error);
      }
      return completed!.status >= 400
        ? Promise.reject(commandError(completed!.status, completed!.response))
        : Promise.resolve(completed!.response);
    }

    if (this.pending.size + this.completed.length >= MAX_DURABLE_COMMANDS) {
      return Promise.reject(new Error("Remote durable command capacity is full"));
    }
    const commandId = randomUUID();
    const encoded = encodeCommand(commandId, action, input);
    if (Buffer.byteLength(encoded) > 16_384) return Promise.reject(new Error("Remote command exceeds 16384-byte protocol limit"));
    return new Promise((resolve, reject) => {
      const command = { commandId, action, input, encoded, orphaned: false, waiters: [{ resolve, reject }] };
      this.pending.set(commandId, command);
      try {
        // The command id and envelope must reach durable storage before the wire.
        this.persist();
      } catch (error) {
        this.pending.delete(commandId);
        reject(error as Error);
        return;
      }
      this.sendEnvelope(encoded);
    });
  }

  close(): void {
    this.stopped = true;
    this.connected = false;
    this.generation += 1;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const socket = this.socket;
    this.socket = undefined;
    if (socket) {
      socket.removeAllListeners();
      socket.on("error", () => {});
      socket.close();
    }
    const error = new Error("Connection closed");
    if (!this.initialSettled) {
      this.initialSettled = true;
      this.initialReject(error);
    }
    for (const command of this.pending.values()) {
      for (const waiter of command.waiters) waiter.reject(error);
      command.waiters = [];
      command.orphaned = true;
    }
  }

  private async connect(): Promise<void> {
    const generation = ++this.generation;
    try {
      const response = await fetch(`${this.baseUrl}/v1/sessions/${encodeURIComponent(this.options.sessionId)}/attach-token`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.options.token}`,
          "content-type": "application/json",
          "x-remote-pi-device": this.options.deviceId,
        },
        body: JSON.stringify({ mode: this.mode }),
      });
      if (!response.ok) throw await responseError(response);
      const attached = await response.json() as { ticket?: unknown };
      if (typeof attached.ticket !== "string") throw new Error("Remote attach response has no ticket");
      if (this.stopped || generation !== this.generation) return;

      const url = new URL(this.baseUrl.replace(/^http/, "ws") + `/v1/sessions/${encodeURIComponent(this.options.sessionId)}/connect`);
      url.searchParams.set("ticket", attached.ticket);
      url.searchParams.set("since", String(this.sequence));
      // Snapshots remain unbounded until remote-pi #19 lands; cap transport
      // memory without applying the daemon's much smaller command limit.
      const socket = new WebSocket(url, { maxPayload: 16 * 1024 * 1024 });
      this.socket = socket;
      socket.on("message", (data, binary) => {
        if (binary || generation !== this.generation) return socket.close(1002, "Invalid server message");
        this.onMessage(data.toString());
      });
      socket.on("error", (error) => this.options.onError?.(error));
      socket.on("close", () => {
        if (generation !== this.generation) return;
        this.connected = false;
        if (!this.stopped) this.scheduleReconnect();
      });
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.options.onError?.(failure);
      if (!this.initialSettled && "status" in failure) {
        this.initialSettled = true;
        this.initialReject(failure);
      } else if (!this.stopped) {
        this.scheduleReconnect();
      }
    }
  }

  private onMessage(raw: string): void {
    if (this.stopped) return;
    let envelope: RemoteEnvelope;
    try {
      envelope = JSON.parse(raw) as RemoteEnvelope;
    } catch {
      return this.socket?.close(1002, "Invalid server message");
    }
    if (envelope.version !== 1) return;
    if (this.recovering && envelope.type !== "snapshot") return;

    if (envelope.type === "snapshot") {
      if (!validSequence(envelope.sequence)) return this.forceSnapshot(new Error("Invalid snapshot sequence"));
      this.handlingSnapshot = true;
      try {
        this.options.onSnapshot(envelope);
        this.sequence = envelope.sequence;
        this.markReady(envelope.mode);
      } catch (error) {
        this.forceSnapshot(error as Error);
      } finally {
        this.handlingSnapshot = false;
      }
    } else if (envelope.type === "ready") {
      if (envelope.sequence !== undefined && !validSequence(envelope.sequence)) {
        return this.forceSnapshot(new Error("Invalid ready sequence"));
      }
      try {
        this.markReady(envelope.mode);
      } catch (error) {
        this.forceSnapshot(error as Error);
      }
    } else if (envelope.type === "event") {
      if (!validSequence(envelope.sequence)) return this.forceSnapshot(new Error("Invalid event sequence"));
      if (envelope.sequence <= this.sequence) return;
      if (envelope.sequence !== this.sequence + 1) return this.forceSnapshot(new Error("Remote event sequence gap"));
      if (!envelope.event || typeof envelope.event !== "object" || Array.isArray(envelope.event)) {
        return this.forceSnapshot(new Error("Invalid remote event"));
      }
      this.options.onEvent(envelope.event as Record<string, unknown>);
      this.sequence = envelope.sequence;
      try {
        this.persist();
      } catch (error) {
        this.forceSnapshot(error as Error);
      }
    } else if (envelope.type === "ack") {
      const commandId = typeof envelope.commandId === "string" ? envelope.commandId : "";
      const command = this.pending.get(commandId);
      if (!command) return;
      const status = validStatus(envelope.status) ? envelope.status : 500;
      const completed = command.orphaned
        ? { action: command.action, input: command.input, status, response: envelope.response }
        : undefined;
      const previousMode = this.mode;
      this.pending.delete(commandId);
      if (completed) this.completed.push(completed);
      if (status < 400 && command.action === "takeover") this.mode = "writer";
      try {
        this.persist();
      } catch (error) {
        this.pending.set(commandId, command);
        if (completed) this.completed.pop();
        this.mode = previousMode;
        return this.reconnectAfterPersistenceFailure(error as Error);
      }
      if (status >= 400) {
        const error = commandError(status, envelope.response);
        for (const waiter of command.waiters) waiter.reject(error);
      } else {
        for (const waiter of command.waiters) waiter.resolve(envelope.response);
      }
    } else if (envelope.type === "error") {
      this.options.onError?.(new Error(String(envelope.error ?? "Remote protocol error")));
    }
  }

  private markReady(mode: unknown): void {
    if (mode !== "writer" && mode !== "observer") throw new Error("Invalid remote attachment mode");
    this.connected = true;
    this.mode = mode;
    this.options.onMode?.(mode);
    this.persist();
    this.recovering = false;
    if (!this.initialSettled) {
      this.initialSettled = true;
      this.initialResolve();
    }
    // Reuse the same command IDs: remote-pi makes reconnect resends idempotent.
    for (const command of this.pending.values()) this.sendEnvelope(command.encoded);
  }

  private persist(): void {
    this.options.onStateChange?.({
      sequence: this.sequence,
      mode: this.mode,
      pending: [...this.pending.values()].map(({ commandId, action, input }) => ({ commandId, action, input })),
      completed: this.completed,
    });
  }

  private forceSnapshot(error: Error): void {
    this.options.onError?.(error);
    this.sequence = 0;
    this.recovering = true;
    this.connected = false;
    this.socket?.close(1002, "Snapshot required");
  }

  private reconnectAfterPersistenceFailure(error: Error): void {
    this.options.onError?.(error);
    this.sequence = 0;
    this.recovering = true;
    this.connected = false;
    this.socket?.close(1011, "State persistence failed");
  }

  private sendEnvelope(encoded: string): void {
    if (this.connected && this.socket?.readyState === WebSocket.OPEN) this.socket.send(encoded);
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.stopped) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect();
    }, this.options.reconnectDelayMs ?? 500);
  }
}

export function safeRemoteBaseUrl(value: string): string {
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const ip = isIP(host);
  const loopback = host === "localhost" || (ip === 4 && host.split(".")[0] === "127") || (ip === 6 && host === "::1");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("remote-pi URL must use HTTPS except on loopback");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("remote-pi URL must not contain credentials, query parameters, or fragments");
  }
  return url.toString().replace(/\/$/, "");
}

function semanticMatch(
  stored: Pick<StoredRemoteCommand, "action" | "input">,
  requested: Pick<StoredRemoteCommand, "action" | "input">,
): boolean {
  if (stored.action === requested.action && JSON.stringify(stored.input) === JSON.stringify(requested.input)) return true;
  return [stored.action, requested.action].every((action) => action === "prompt" || action === "follow-up") &&
    typeof stored.input.message === "string" && stored.input.message === requested.input.message;
}

function encodeCommand(commandId: string, action: string, input: Record<string, unknown>): string {
  return JSON.stringify({ ...input, version: 1, type: "command", action, commandId });
}

function validSequence(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function validStatus(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 100 && (value as number) <= 599;
}

function commandError(status: number, response: unknown): RemoteCommandError {
  const error = new Error(`${status} remote command failed`) as RemoteCommandError;
  error.status = status;
  error.response = response;
  return error;
}

async function responseError(response: Response): Promise<RemoteCommandError> {
  const error = new Error(`${response.status} remote request failed`) as RemoteCommandError;
  error.status = response.status;
  error.response = await response.text();
  return error;
}
