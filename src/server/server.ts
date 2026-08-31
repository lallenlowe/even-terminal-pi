import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { createPiProvider, type PiProviderConfig } from "../even/provider.js";
import { createRemotePiProvider } from "../even/remote-provider.js";
import type { EvenProvider, ProviderDecision } from "../even/events.js";
import { addClient, emit, getMessages } from "./bus.js";

export interface ServerOptions extends PiProviderConfig {
  port?: number;
  token?: string;
  /** Use remote-pi instead of spawning a local pi process. */
  remoteUrl?: string;
  /** Server-side remote-pi bearer token; never returned to the Even app. */
  remoteToken?: string;
  remoteDeviceId?: string;
  remoteStatePath?: string;
  remoteReconnectDelayMs?: number;
  /** Bind host. Default 0.0.0.0 (LAN reachable). */
  host?: string;
  /** Log every request (method, path, status, ms). Default true. */
  logRequests?: boolean;
}

interface Started {
  port: number;
  token: string;
  provider: EvenProvider;
  close: () => Promise<void>;
}

// Reproduces even-terminal's /api contract (auth + SSE + REST) so the Even
// phone app connects to us directly. The app is just an SSE/REST client; it
// cannot tell this apart from the official server.
export async function startServer(opts: ServerOptions = {}): Promise<Started> {
  const port = opts.port ?? Number(process.env.PORT ?? 3456);
  const host = opts.host ?? "0.0.0.0";
  const token = opts.token ?? process.env.BRIDGE_TOKEN ?? randomBytes(16).toString("hex");
  if (Boolean(opts.remoteUrl) !== Boolean(opts.remoteToken)) {
    throw new Error("remoteUrl and remoteToken must be configured together");
  }
  const provider = opts.remoteUrl && opts.remoteToken
    ? createRemotePiProvider(emit, {
        remoteUrl: opts.remoteUrl,
        remoteToken: opts.remoteToken,
        deviceId: opts.remoteDeviceId,
        statePath: opts.remoteStatePath,
        reconnectDelayMs: opts.remoteReconnectDelayMs,
      })
    : createPiProvider(emit, opts);

  const logRequests = opts.logRequests ?? true;
  const sseClients = new Set<ServerResponse>();
  const server = createServer((req, res) => {
    const startedAt = Date.now();
    if (logRequests) {
      const ip = req.socket.remoteAddress?.replace("::ffff:", "") ?? "?";
      res.on("finish", () => {
        const ms = Date.now() - startedAt;
        // Redact the token from logged URLs.
        const url = (req.url ?? "").replace(/token=[^&]*/, "token=***");
        console.log(`[${ip}] ${res.statusCode} ${req.method} ${url} ${ms}ms`);
      });
    }
    handle(req, res, provider, token, sseClients).catch((err) => {
      sendJson(res, 500, { error: err?.message ?? String(err) });
    });
  });

  await new Promise<void>((resolve) => server.listen(port, host, resolve));

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;

  return {
    port: actualPort,
    token,
    provider,
    close: async () => {
      await provider.close?.();
      for (const response of sseClients) response.destroy();
      sseClients.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  res.end(data);
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let buf = "";
    req.on("data", (c) => (buf += c));
    req.on("end", () => {
      if (!buf) return resolve({});
      try {
        resolve(JSON.parse(buf));
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

function checkAuth(url: URL, req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization;
  const provided = header?.startsWith("Bearer ") ? header.slice(7) : url.searchParams.get("token");
  return provided === token;
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  provider: EvenProvider,
  token: string,
  sseClients: Set<ServerResponse>,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const { pathname } = url;

  // CORS preflight
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Authorization,Content-Type",
    });
    res.end();
    return;
  }

  if (pathname === "/health") {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (!pathname.startsWith("/api/")) {
    sendJson(res, 404, { error: "Not found" });
    return;
  }

  if (!checkAuth(url, req, token)) {
    sendJson(res, 401, { error: "Unauthorized" });
    return;
  }

  // ── SSE stream ────────────────────────────────────────────────────────────
  if (pathname === "/api/events" && req.method === "GET") {
    const sessionId = url.searchParams.get("sessionId");
    if (!sessionId) {
      sendJson(res, 400, { error: "Missing 'sessionId' query parameter" });
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "Access-Control-Allow-Origin": "*",
    });
    res.write(":ok\n\n");
    const remove = addClient(sessionId, res, url.searchParams.get("needReplay") === "true");
    sseClients.add(res);
    const heartbeat = setInterval(() => {
      try {
        res.write(":heartbeat\n\n");
      } catch {
        clearInterval(heartbeat);
        remove();
      }
    }, 15000);
    req.on("close", () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
      remove();
    });
    return;
  }

  // ── REST ──────────────────────────────────────────────────────────────────
  const body = req.method === "POST" ? await readBody(req) : {};

  if (pathname === "/api/sessions" && req.method === "GET") {
    const limit = Number(url.searchParams.get("limit")) || 10;
    const cwd = url.searchParams.get("cwd") || undefined;
    const sessions = await provider.listSessions(limit, cwd);
    await Promise.all(
      sessions.slice(0, 10).map(async (s, i) => {
        if (s.status) return;
        sessions[i]!.status = await provider.getSessionStatus(s.id);
      }),
    );
    sendJson(res, 200, { sessions });
    return;
  }

  if (pathname === "/api/info" && req.method === "GET") {
    sendJson(res, 200, await provider.getInfo());
    return;
  }

  // Tolerant stubs the Even app may poll on connect. No-ops for us.
  if (pathname === "/api/update-check" && req.method === "GET") {
    sendJson(res, 200, {
      packageName: "even-terminal-pi",
      currentVersion: "0.1.0",
      newestVersion: null,
      updateAvailable: false,
      checkedAt: new Date().toISOString(),
    });
    return;
  }

  if (pathname === "/api/metrics" && req.method === "GET") {
    sendJson(res, 200, { codex: { subscribedSessions: [] } });
    return;
  }

  if (pathname === "/api/codex/ensure-app-server" && req.method === "POST") {
    // pi has no codex app-server; report not-started so the app moves on.
    sendJson(res, 200, { started: false });
    return;
  }

  if (pathname === "/api/prompt" && req.method === "POST") {
    const { text, sessionId, cwd } = body as { text?: string; sessionId?: string; cwd?: string };
    console.log(`[prompt] session=${sessionId ?? "(new)"} text=${JSON.stringify((text ?? "").slice(0, 80))}`);
    if (!text || typeof text !== "string") {
      sendJson(res, 400, { error: "Missing 'text' field" });
      return;
    }
    const result = await provider.prompt(sessionId, text, cwd);
    sendJson(res, 202, { ok: true, sessionId: result.sessionId, provider: result.provider });
    return;
  }

  if (pathname === "/api/permission-response" && req.method === "POST") {
    const { sessionId, decision } = body as { sessionId?: string; decision?: ProviderDecision };
    console.log(`[permission-response] session=${sessionId ?? "(none)"} decision=${decision ?? "deny"}`);
    if (!sessionId) return void sendJson(res, 400, { error: "Missing 'sessionId'" });
    if (!provider.getStatus(sessionId)) return void sendJson(res, 404, { error: "Session not found" });
    provider.respondPermission(sessionId, decision || "deny");
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === "/api/question-response" && req.method === "POST") {
    const { sessionId, answer } = body as { sessionId?: string; answer?: string };
    console.log(`[question-response] session=${sessionId ?? "(none)"} answer=${JSON.stringify((answer ?? "skip").slice(0, 80))}`);
    if (!sessionId) return void sendJson(res, 400, { error: "Missing 'sessionId'" });
    if (!provider.getStatus(sessionId)) return void sendJson(res, 404, { error: "Session not found" });
    provider.respondQuestion(sessionId, answer || "skip");
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === "/api/interrupt" && req.method === "POST") {
    const { sessionId } = body as { sessionId?: string };
    if (!sessionId) return void sendJson(res, 400, { error: "Missing 'sessionId'" });
    if (!provider.getStatus(sessionId)) return void sendJson(res, 404, { error: "Session not found" });
    provider.interrupt(sessionId);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === "/api/status" && req.method === "GET") {
    const sessionId = url.searchParams.get("sessionId");
    if (!sessionId) return void sendJson(res, 400, { error: "Missing 'sessionId'" });
    const status = provider.getStatus(sessionId);
    if (!status) return void sendJson(res, 404, { error: "Session not found" });
    sendJson(res, 200, { state: status.state, sessionId, provider: status.provider });
    return;
  }

  if (pathname === "/api/messages" && req.method === "GET") {
    const sessionId = url.searchParams.get("sessionId");
    if (!sessionId) return void sendJson(res, 400, { error: "Missing 'sessionId'" });
    const after = parseInt(url.searchParams.get("after") ?? "0", 10) || 0;
    const status = provider.getStatus(sessionId);
    sendJson(res, 200, {
      messages: getMessages(sessionId, after),
      state: status?.state ?? "idle",
      sessionId,
      provider: status?.provider ?? "pi",
    });
    return;
  }

  // GET /api/sessions/:id/history
  const histMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/history$/);
  if (histMatch && req.method === "GET") {
    const id = decodeURIComponent(histMatch[1]!);
    const limit = Math.min(parseInt(url.searchParams.get("limit") ?? "10", 10) || 10, 10);
    const history = await provider.getHistory(id, limit);
    sendJson(res, 200, { history });
    return;
  }

  sendJson(res, 404, { error: "Not found" });
}
