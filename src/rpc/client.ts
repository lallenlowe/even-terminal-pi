import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { LineSplitter } from "./framing.js";
import {
  DIALOG_METHODS,
  type ExtensionUiRequest,
  type ExtensionUiResponse,
  type RpcCommand,
  type RpcInbound,
  type RpcResponse,
} from "./types.js";

export interface PiRpcClientOptions {
  /** Path to the pi binary. Default: "pi" (resolved on PATH). */
  bin?: string;
  /** Working directory for the agent. */
  cwd?: string;
  /** Resume a specific existing session by id/partial-UUID (→ `--session`). */
  resume?: string;
  /** Model pattern, e.g. "anthropic/claude-..." optionally ":<thinking>". */
  model?: string;
  /** Display name for the session. */
  name?: string;
  /** Extra args appended to `pi --mode rpc`. */
  extraArgs?: string[];
  /** Env overrides for the child. */
  env?: NodeJS.ProcessEnv;
  /** Called for unhandled stderr lines (diagnostics). */
  onStderr?: (line: string) => void;
}

type PendingResponse = {
  resolve: (r: RpcResponse) => void;
  reject: (e: Error) => void;
};

/**
 * Spawns and talks to one `pi --mode rpc` subprocess.
 *
 * Responsibilities (transport only — no even-terminal semantics here):
 *  - strict LF-only JSONL framing
 *  - command/response correlation by `id`
 *  - re-emit every inbound event for higher layers
 *  - surface extension_ui_request dialogs and let callers respond by id
 */
export class PiRpcClient extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly splitter = new LineSplitter();
  private readonly pending = new Map<string, PendingResponse>();
  private closed = false;

  constructor(private readonly opts: PiRpcClientOptions = {}) {
    super();
  }

  get running(): boolean {
    return !!this.child && !this.closed;
  }

  start(): void {
    if (this.child) throw new Error("PiRpcClient already started");
    const bin = this.opts.bin ?? "pi";
    const args = ["--mode", "rpc"];
    if (this.opts.model) args.push("--model", this.opts.model);
    if (this.opts.name) args.push("--name", this.opts.name);
    // Resume a SPECIFIC session by id. `--resume`/`-r` opens pi's interactive
    // picker; `--session <id>` resumes the given partial-UUID directly.
    if (this.opts.resume) args.push("--session", this.opts.resume);
    if (this.opts.extraArgs) args.push(...this.opts.extraArgs);

    const child = spawn(bin, args, {
      cwd: this.opts.cwd,
      env: { ...process.env, ...this.opts.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk: string) => {
      for (const line of this.splitter.push(chunk)) this.handleLine(line);
    });

    const errSplitter = new LineSplitter();
    child.stderr.on("data", (chunk: string) => {
      for (const line of errSplitter.push(chunk)) {
        this.opts.onStderr?.(line);
      }
    });

    child.on("exit", (code, signal) => {
      this.closed = true;
      for (const [, p] of this.pending) {
        p.reject(new Error(`pi exited (code=${code} signal=${signal}) before responding`));
      }
      this.pending.clear();
      this.emit("exit", { code, signal });
    });

    child.on("error", (err) => {
      this.closed = true;
      this.emit("error", err);
    });
  }

  private handleLine(line: string): void {
    let msg: RpcInbound;
    try {
      msg = JSON.parse(line) as RpcInbound;
    } catch {
      this.emit("malformed", line);
      return;
    }

    if (msg.type === "response") {
      const r = msg as RpcResponse;
      if (r.id && this.pending.has(r.id)) {
        this.pending.get(r.id)!.resolve(r);
        this.pending.delete(r.id);
      }
      this.emit("response", r);
      return;
    }

    if (msg.type === "extension_ui_request") {
      this.emit("ui_request", msg as ExtensionUiRequest);
      return;
    }

    // Everything else is an agent event.
    this.emit("event", msg);
  }

  /** Send a command. Returns the correlated response (dialog/fire-and-forget aside). */
  send(cmd: RpcCommand, timeoutMs = 30_000): Promise<RpcResponse> {
    if (!this.child || this.closed) {
      return Promise.reject(new Error("pi process not running"));
    }
    const id = cmd.id ?? randomUUID();
    const payload = { ...cmd, id };
    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC command "${cmd.type}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.writeLine(payload);
    });
  }

  /** Fire a command without awaiting a correlated response. */
  fire(cmd: RpcCommand): void {
    if (!this.child || this.closed) return;
    this.writeLine({ ...cmd, id: cmd.id ?? randomUUID() });
  }

  /** Respond to an extension_ui_request dialog. */
  respondUi(res: ExtensionUiResponse): void {
    this.writeLine(res);
  }

  private writeLine(obj: unknown): void {
    this.child?.stdin.write(JSON.stringify(obj) + "\n");
  }

  static isDialog(req: ExtensionUiRequest): boolean {
    return DIALOG_METHODS.has(req.method);
  }

  async stop(): Promise<void> {
    if (!this.child) return;
    this.closed = true;
    this.child.stdin.end();
    const child = this.child;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 2000);
      child.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
      child.kill("SIGTERM");
    });
    this.child = null;
  }
}
