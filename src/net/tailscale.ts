import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

/**
 * Tailscale lets the glasses reach this server over cellular without exposing it
 * publicly: the phone and this Mac join the same private tailnet (WireGuard) and
 * talk over the 100.x CGNAT range or a MagicDNS name. The Even app accepts any
 * URL, so we just advertise the tailnet address instead of the LAN IP. The auth
 * token is still required — the tailnet is transport, not authorization.
 */

/** Candidate locations for the tailscale CLI (PATH + macOS GUI app bundle). */
const CLI_CANDIDATES = [
  "tailscale",
  "/usr/local/bin/tailscale",
  "/opt/homebrew/bin/tailscale",
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
];

export interface TailscaleInfo {
  /** Tailnet IPv4 (100.x.y.z). */
  ip?: string;
  /** MagicDNS name (e.g. my-mac.tailnet-name.ts.net), trailing dot stripped. */
  dnsName?: string;
  /** Whether the node is currently logged in / running. */
  running: boolean;
  /** Human-readable reason when we couldn't resolve an address. */
  error?: string;
}

/** Locate a usable tailscale CLI, or undefined if none is installed. */
export function findTailscaleCli(): string | undefined {
  for (const cand of CLI_CANDIDATES) {
    if (cand.includes("/")) {
      if (existsSync(cand)) return cand;
      continue;
    }
    // bare name: probe via the shell
    try {
      execFileSync(cand, ["version"], { stdio: "ignore" });
      return cand;
    } catch {
      /* not on PATH */
    }
  }
  return undefined;
}

/**
 * Common locations for a userspace-mode tailscaled control socket. A no-sudo
 * `tailscaled --tun=userspace-networking` listens on a custom socket the bare
 * CLI can't find (it dials /var/run/tailscaled.socket), so we auto-detect.
 */
const SOCKET_CANDIDATES = [
  `${process.env.HOME ?? ""}/.tailscale/tailscaled.sock`,
];

/**
 * Extra CLI args to reach the daemon. Prefers an explicit TAILSCALE_SOCKET, then
 * auto-detects a known userspace socket path, so `--tailscale` works without the
 * env var. Falls back to no override (default system socket) when none exists.
 */
function socketArgs(): string[] {
  const sock = process.env.TAILSCALE_SOCKET;
  if (sock) return ["--socket", sock];
  for (const cand of SOCKET_CANDIDATES) {
    if (cand && existsSync(cand)) return ["--socket", cand];
  }
  return [];
}

interface TsStatus {
  BackendState?: string;
  Self?: { TailscaleIPs?: string[]; DNSName?: string };
}

/**
 * Resolve this node's tailnet address. Returns running:false (with an error
 * hint) when Tailscale isn't installed or the node isn't logged in, so the CLI
 * can fall back to LAN gracefully.
 */
export function tailscaleInfo(cli?: string): TailscaleInfo {
  const bin = cli ?? findTailscaleCli();
  if (!bin) {
    return { running: false, error: "tailscale not installed" };
  }

  let status: TsStatus;
  try {
    const raw = execFileSync(bin, [...socketArgs(), "status", "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    status = JSON.parse(raw) as TsStatus;
  } catch {
    return { running: false, error: "tailscale status failed (is the daemon running?)" };
  }

  const state = status.BackendState ?? "";
  if (state !== "Running") {
    return { running: false, error: `tailscale not running (state: ${state || "unknown"})` };
  }

  const ip = (status.Self?.TailscaleIPs ?? []).find((a) => a.includes("."));
  const dnsName = status.Self?.DNSName?.replace(/\.$/, "") || undefined;
  if (!ip && !dnsName) {
    return { running: true, error: "no tailnet address found" };
  }
  return { ip, dnsName, running: true };
}

/**
 * Best host to advertise for a tailnet URL. Prefers MagicDNS name (stable,
 * readable) over the raw 100.x IP.
 */
export function tailscaleHost(info: TailscaleInfo): string | undefined {
  return info.dnsName ?? info.ip;
}
