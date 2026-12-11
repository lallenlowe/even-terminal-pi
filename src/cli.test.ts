import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, request } from "node:http";
import { networkInterfaces } from "node:os";
import { once } from "node:events";

async function freePort(): Promise<number> {
  const s = createServer().listen(0, "127.0.0.1");
  await once(s, "listening");
  const port = (s.address() as { port: number }).port;
  s.close();
  await once(s, "close");
  return port;
}

function status(host: string, port: number): Promise<number | "refused"> {
  return new Promise((resolve) => {
    const req = request({ host, port, path: "/api/sessions", timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", () => resolve("refused"));
    req.on("timeout", () => { req.destroy(); resolve("refused"); });
    req.end();
  });
}

const lan = Object.values(networkInterfaces()).flat().find((i) => i?.family === "IPv4" && !i.internal)?.address;

test("--bind 127.0.0.1 listens on loopback only", async (t) => {
  const port = await freePort();
  const child = spawn(process.execPath, ["dist/cli.js", "--port", String(port), "--bind", "127.0.0.1", "--token", "t"], { stdio: "ignore" });
  t.after(() => child.kill());
  for (let i = 0; i < 40 && (await status("127.0.0.1", port)) === "refused"; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(await status("127.0.0.1", port), 401);
  if (lan) assert.equal(await status(lan, port), "refused", "must not answer on the LAN address");
});
