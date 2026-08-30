import { randomUUID } from "node:crypto";
import WebSocket from "ws";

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

export interface RemotePiChannelOptions {
  baseUrl: string;
  token: string;
  sessionId: string;
  deviceId: string;
  mode?: AttachmentMode;
  reconnectDelayMs?: number;
  onSnapshot(envelope: RemoteEnvelope): void;
  onEvent(event: Record<string, unknown>): void;
  onMode?(mode: AttachmentMode): void;
  onError?(error: Error): void;
}

interface PendingCommand {
  encoded: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/** One resumable remote-pi v1 attachment. Canonical state remains remote. */
export class RemotePiChannel {
  private readonly baseUrl: string;
  private readonly pending = new Map<string, PendingCommand>();
  private socket?: WebSocket;
  private sequence = 0;
  private stopped = false;
  private connected = false;
  private reconnectTimer?: NodeJS.Timeout;
  private generation = 0;
  private initialResolve!: () => void;
  private initialReject!: (error: Error) => void;
  private initialSettled = false;
  readonly ready: Promise<void>;

  constructor(private readonly options: RemotePiChannelOptions) {
    this.baseUrl = safeRemoteBaseUrl(options.baseUrl);
    this.ready = new Promise<void>((resolve, reject) => {
      this.initialResolve = resolve;
      this.initialReject = reject;
    });
    void this.connect();
  }

  get cursor(): number {
    return this.sequence;
  }

  send(action: string, input: Record<string, unknown> = {}): Promise<unknown> {
    const commandId = randomUUID();
    const envelope: RemoteEnvelope = { version: 1, type: "command", action, commandId, ...input };
    const encoded = JSON.stringify(envelope);
    if (Buffer.byteLength(encoded) > 16_384) return Promise.reject(new Error("Remote command exceeds 16384-byte protocol limit"));
    return new Promise((resolve, reject) => {
      this.pending.set(commandId, { encoded, resolve, reject });
      this.sendEnvelope(encoded);
    });
  }

  close(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.socket?.close();
    const error = new Error("Connection closed");
    if (!this.initialSettled) {
      this.initialSettled = true;
      this.initialReject(error);
    }
    for (const command of this.pending.values()) command.reject(error);
    this.pending.clear();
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
        body: JSON.stringify({ mode: this.options.mode ?? "writer" }),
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
    let envelope: RemoteEnvelope;
    try {
      envelope = JSON.parse(raw) as RemoteEnvelope;
    } catch {
      return this.socket?.close(1002, "Invalid server message");
    }
    if (envelope.version !== 1) return;

    if (envelope.type === "snapshot") {
      this.options.onSnapshot(envelope);
      if (typeof envelope.sequence === "number") this.sequence = envelope.sequence;
      this.markReady(envelope.mode);
    } else if (envelope.type === "ready") {
      this.markReady(envelope.mode);
    } else if (envelope.type === "event") {
      if (typeof envelope.sequence !== "number" || envelope.sequence <= this.sequence) return;
      if (envelope.event && typeof envelope.event === "object") {
        this.options.onEvent(envelope.event as Record<string, unknown>);
      }
      this.sequence = envelope.sequence;
    } else if (envelope.type === "ack") {
      const commandId = typeof envelope.commandId === "string" ? envelope.commandId : "";
      const command = this.pending.get(commandId);
      if (!command) return;
      this.pending.delete(commandId);
      const status = typeof envelope.status === "number" ? envelope.status : 500;
      if (status >= 400) {
        const error = new Error(`${status} remote command failed`) as RemoteCommandError;
        error.status = status;
        error.response = envelope.response;
        command.reject(error);
      } else {
        command.resolve(envelope.response);
      }
    } else if (envelope.type === "error") {
      this.options.onError?.(new Error(String(envelope.error ?? "Remote protocol error")));
    }
  }

  private markReady(mode: unknown): void {
    this.connected = true;
    if (mode === "writer" || mode === "observer") this.options.onMode?.(mode);
    if (!this.initialSettled) {
      this.initialSettled = true;
      this.initialResolve();
    }
    // Reuse the same command IDs: remote-pi makes reconnect resends idempotent.
    for (const command of this.pending.values()) this.sendEnvelope(command.encoded);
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
  const loopback = url.hostname === "localhost" || url.hostname === "::1" || /^127\./.test(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("remote-pi URL must use HTTPS except on loopback");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("remote-pi URL must not contain credentials, query parameters, or fragments");
  }
  return url.toString().replace(/\/$/, "");
}

async function responseError(response: Response): Promise<RemoteCommandError> {
  const error = new Error(`${response.status} remote request failed`) as RemoteCommandError;
  error.status = response.status;
  error.response = await response.text();
  return error;
}
