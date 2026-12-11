import type { TailscaleInfo } from "./tailscale.js";

/**
 * Pick the address the server listens on. Default is the historic wildcard.
 * "tailscale" binds to this node's tailnet IPv4 only, and refuses to start when
 * that address is unavailable: silently widening to 0.0.0.0 would defeat the point.
 */
export function resolveBind(arg: string | undefined, ts: TailscaleInfo): string {
  if (!arg) return "0.0.0.0";
  if (arg !== "tailscale") return arg;
  if (ts.ip) return ts.ip;
  throw new Error(`--bind tailscale: ${ts.error ?? "no tailnet address"}`);
}
