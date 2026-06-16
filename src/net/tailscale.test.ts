import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tailscaleInfo, tailscaleHost } from "./tailscale.js";

// Keep tests hermetic regardless of the developer's environment: a real
// TAILSCALE_SOCKET would prepend `--socket <path>` to the CLI args.
delete process.env.TAILSCALE_SOCKET;

/** Write a fake `tailscale` executable that prints the given status JSON. */
function fakeCli(statusJson: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ts-fake-"));
  const bin = join(dir, "tailscale");
  // Print the fixed JSON whenever "status" appears in the args (tolerating a
  // leading --socket <path>); succeed silently otherwise (e.g. `version`).
  writeFileSync(
    bin,
    `#!/usr/bin/env bash\nfor a in "$@"; do if [ "$a" = "status" ]; then cat <<'JSON'\n${statusJson}\nJSON\n  break; fi; done\nexit 0\n`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

test("tailscaleInfo parses a running node's IP and DNS name", () => {
  const bin = fakeCli(
    JSON.stringify({
      BackendState: "Running",
      Self: {
        TailscaleIPs: ["100.101.102.103", "fd7a:115c::1"],
        DNSName: "my-mac.tail1234.ts.net.",
      },
    }),
  );
  const info = tailscaleInfo(bin);
  assert.equal(info.running, true);
  assert.equal(info.ip, "100.101.102.103");
  assert.equal(info.dnsName, "my-mac.tail1234.ts.net"); // trailing dot stripped
  // Host prefers the readable DNS name.
  assert.equal(tailscaleHost(info), "my-mac.tail1234.ts.net");
});

test("tailscaleInfo reports not-running when the node is stopped", () => {
  const bin = fakeCli(JSON.stringify({ BackendState: "Stopped", Self: {} }));
  const info = tailscaleInfo(bin);
  assert.equal(info.running, false);
  assert.match(info.error ?? "", /not running/i);
});

test("tailscaleHost falls back to the IP when there's no DNS name", () => {
  const bin = fakeCli(
    JSON.stringify({ BackendState: "Running", Self: { TailscaleIPs: ["100.64.0.7"] } }),
  );
  const info = tailscaleInfo(bin);
  assert.equal(tailscaleHost(info), "100.64.0.7");
});
