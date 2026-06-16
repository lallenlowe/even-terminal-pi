import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  encodeCwdDir,
  listSessionFiles,
  findSessionFile,
  readHistory,
  readUsageTotals,
  readRecentModel,
} from "./session-files.js";

function fixture(): { agentDir: string; cwd: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "etpi-"));
  const agentDir = join(root, ".pi", "agent");
  const cwd = "/Users/test/proj";
  const dir = join(agentDir, "sessions", encodeCwdDir(cwd));
  mkdirSync(dir, { recursive: true });

  // session A — newer, has a name + usage + model
  const a = [
    JSON.stringify({ type: "session", version: 3, id: "aaaa-1111", timestamp: "2026-01-01T00:00:00.000Z", cwd }),
    JSON.stringify({ type: "session_info", name: "Refactor auth" }),
    JSON.stringify({ type: "message", message: { role: "user", content: "do the thing" } }),
    JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "done" }],
        provider: "vertex",
        model: "claude-opus-4-8",
        usage: { input: 2, output: 5, totalTokens: 100, cost: { total: 0.25 } },
      },
    }),
    JSON.stringify({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "more" }], usage: { totalTokens: 50, cost: { total: 0.1 } } },
    }),
  ].join("\n");
  writeFileSync(join(dir, "2026-01-01T00-00-00-000Z_aaaa-1111.jsonl"), a);

  // session B — older, no name (first prompt is the title)
  const b = [
    JSON.stringify({ type: "session", version: 3, id: "bbbb-2222", timestamp: "2025-12-01T00:00:00.000Z", cwd }),
    JSON.stringify({ type: "message", message: { role: "user", content: "first prompt here" } }),
  ].join("\n");
  const fb = join(dir, "2025-12-01T00-00-00-000Z_bbbb-2222.jsonl");
  writeFileSync(fb, b);
  // make A newer than B by mtime
  const now = Date.now();
  utimesSync(fb, new Date(now - 100000), new Date(now - 100000));
  utimesSync(join(dir, "2026-01-01T00-00-00-000Z_aaaa-1111.jsonl"), new Date(now), new Date(now));

  return { agentDir, cwd, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("listSessionFiles returns newest first, with names + first-prompt fallback", () => {
  const { agentDir, cwd, cleanup } = fixture();
  try {
    const list = listSessionFiles(10, cwd, agentDir);
    assert.equal(list.length, 2);
    assert.equal(list[0]?.id, "aaaa-1111");
    assert.equal(list[0]?.title, "Refactor auth");
    assert.equal(list[1]?.id, "bbbb-2222");
    assert.equal(list[1]?.title, "first prompt here");
    assert.equal(list[0]?.provider, "claude"); // wire label (we run pi underneath)
    assert.equal(list[0]?.cwd, cwd);
  } finally {
    cleanup();
  }
});

test("listSessionFiles respects limit", () => {
  const { agentDir, cwd, cleanup } = fixture();
  try {
    assert.equal(listSessionFiles(1, cwd, agentDir).length, 1);
  } finally {
    cleanup();
  }
});

test("findSessionFile locates by id suffix", () => {
  const { agentDir, cwd, cleanup } = fixture();
  try {
    const f = findSessionFile("aaaa-1111", agentDir);
    assert.ok(f && f.endsWith("_aaaa-1111.jsonl"));
    assert.equal(findSessionFile("nope", agentDir), null);
    void cwd;
  } finally {
    cleanup();
  }
});

test("readHistory returns user+assistant text turns", () => {
  const { agentDir, cleanup } = fixture();
  try {
    const h = readHistory("aaaa-1111", 10, agentDir);
    assert.deepEqual(h, [
      { role: "user", text: "do the thing" },
      { role: "assistant", text: "done" },
      { role: "assistant", text: "more" },
    ]);
  } finally {
    cleanup();
  }
});

test("readUsageTotals sums tokens + cost", () => {
  const { agentDir, cleanup } = fixture();
  try {
    const u = readUsageTotals("aaaa-1111", agentDir);
    assert.equal(u.totalTokens, 150);
    assert.ok(Math.abs(u.costUsd - 0.35) < 1e-9);
  } finally {
    cleanup();
  }
});

test("readRecentModel finds last assistant model", () => {
  const { agentDir, cwd, cleanup } = fixture();
  try {
    assert.equal(readRecentModel(cwd, agentDir), "claude-opus-4-8");
  } finally {
    cleanup();
  }
});

test("missing root yields empty list, not a throw", () => {
  assert.deepEqual(listSessionFiles(10, "/no/such", "/no/such/agent"), []);
});
