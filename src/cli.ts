#!/usr/bin/env node
import { homedir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import qrcode from "qrcode-terminal";
import { startServer } from "./server/server.js";
import { tailscaleInfo, tailscaleHost } from "./net/tailscale.js";

interface Args {
  port?: number;
  token?: string;
  cwd?: string;
  model?: string;
  bin?: string;
  allCwds?: boolean;
  tailscale?: boolean;
  remoteUrl?: string;
  remoteDeviceId?: string;
  remoteState?: string;
  help?: boolean;
}

function parseArgs(argv: string[]): Args {
  const a: Args = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case "-p":
      case "--port":
        a.port = Number(next());
        break;
      case "-t":
      case "--token":
        a.token = next();
        break;
      case "-d":
      case "--cwd":
        a.cwd = next();
        break;
      case "--model":
        a.model = next();
        break;
      case "--pi-bin":
        a.bin = next();
        break;
      case "-a":
      case "--all-cwds":
      case "--all":
        a.allCwds = true;
        break;
      case "-T":
      case "--tailscale":
      case "--ts":
        a.tailscale = true;
        break;
      case "--remote-url":
        a.remoteUrl = next();
        break;
      case "--remote-device-id":
        a.remoteDeviceId = next();
        break;
      case "--remote-state":
        a.remoteState = next();
        break;
      case "-h":
      case "--help":
        a.help = true;
        break;
    }
  }
  return a;
}

function lanAddress(): string | undefined {
  for (const ifaces of Object.values(networkInterfaces())) {
    for (const iface of ifaces ?? []) {
      if (iface.family === "IPv4" && !iface.internal) return iface.address;
    }
  }
  return undefined;
}

const HELP = `even-terminal-pi — run pi on Even Realities G2 glasses

Usage: even-terminal-pi [options]

Options:
  -p, --port <n>       Port to listen on (default 3456)
  -t, --token <str>    Fixed auth token (default: random per run)
  -d, --cwd <path>     Working directory for pi (default: current dir)
  -a, --all-cwds       List resumable sessions from ALL project dirs, not just
                       --cwd. Resuming one runs pi in that session's own dir.
  -T, --tailscale      Advertise this server's Tailscale address so the glasses
                       can reach it over cellular (same private tailnet, no
                       public exposure). Requires Tailscale running on both.
      --model <id>     pi model pattern (e.g. anthropic/claude-...)
      --pi-bin <path>  Path to the pi binary (default: "pi")
      --remote-url <u> Use remote-pi v1 instead of a local pi process
      --remote-device-id <id>
                       Override the persisted relay device id
      --remote-state <path>
                       Durable relay state (default: ~/.even-terminal-pi/remote-state.json)
  -h, --help           Show this help

Remote mode also reads REMOTE_PI_URL, REMOTE_PI_TOKEN,
REMOTE_PI_DEVICE_ID, and REMOTE_PI_STATE. The remote token is never sent to
or stored by the relay state file.

Open the Even app and scan the QR, or paste the URL + token.
`;

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }

  const port = args.port ?? Number(process.env.PORT ?? 3456);
  const token = args.token ?? process.env.BRIDGE_TOKEN ?? randomBytes(16).toString("hex");
  const cwd = args.cwd ?? process.cwd();
  const remoteUrl = args.remoteUrl ?? process.env.REMOTE_PI_URL;
  const remoteToken = process.env.REMOTE_PI_TOKEN;
  const remoteDeviceId = args.remoteDeviceId ?? process.env.REMOTE_PI_DEVICE_ID;
  const remoteStatePath = args.remoteState ?? process.env.REMOTE_PI_STATE ??
    (remoteUrl ? join(homedir(), ".even-terminal-pi", "remote-state.json") : undefined);

  const { close } = await startServer({
    port,
    token,
    cwd,
    model: args.model,
    bin: args.bin,
    allCwds: args.allCwds,
    remoteUrl,
    remoteToken,
    remoteDeviceId,
    remoteStatePath,
  });

  const ip = lanAddress() ?? "localhost";
  // Present as "claude": the Even app only knows claude/codex and filters its
  // session list by provider, so a "pi" label hides every session. We run pi
  // underneath regardless.
  const query = `token=${token}&defaultProvider=claude`;
  const lanUrl = `http://${ip}:${port}?${query}`;

  // Resolve a tailnet host when --tailscale is set. The QR points at the
  // tailnet URL (reachable over cellular) when available; otherwise LAN.
  let tsUrl: string | undefined;
  let tsHost: string | undefined;
  let tsWarning: string | undefined;
  if (args.tailscale) {
    const info = tailscaleInfo();
    tsHost = tailscaleHost(info);
    if (tsHost) {
      tsUrl = `http://${tsHost}:${port}?${query}`;
    } else {
      tsWarning = info.error ?? "tailscale address unavailable";
    }
  }

  const qrUrl = tsUrl ?? lanUrl;

  const line = "─".repeat(54);
  console.log(`\n  even-terminal-pi · pi on your G2 glasses`);
  console.log(`  ${line}`);
  console.log(`  Local :  http://localhost:${port}`);
  console.log(`  LAN   :  http://${ip}:${port}`);
  if (tsHost) console.log(`  Tailnet: http://${tsHost}:${port}  (reachable over cellular)`);
  else if (args.tailscale) console.log(`  Tailnet: unavailable — ${tsWarning} (falling back to LAN)`);
  console.log(`  App token: ${token}`);
  if (remoteUrl) {
    const url = new URL(remoteUrl);
    console.log(`  Remote: ${url.origin}${url.pathname.replace(/\/$/, "")} (remote token kept server-side)`);
  }
  else {
    console.log(`  CWD   :  ${cwd}${args.allCwds ? "  (+ all dirs for resume)" : ""}`);
    console.log(`  Model :  ${args.model ?? "(pi default)"}`);
  }
  console.log(`  ${line}\n`);
  console.log(`  Scan in the Even app${tsUrl ? " (tailnet — works remotely)" : ""}:\n`);
  qrcode.generate(qrUrl, { small: true }, (code) => {
    console.log(code);
    console.log(`  ${qrUrl}\n`);
  });

  const shutdown = async () => {
    await close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(`fatal: ${err?.message ?? err}`);
  process.exit(1);
});
