// Live end-to-end probe: spawn pi via the provider, send one prompt, and print
// every translated EvenMessage. This is the "get real payloads first" tool.
//
//   npm run build && node dist/dev/rpc-probe.js "what is 2+2? one word."

import { createPiProvider } from "../even/provider.js";
import type { EvenMessage } from "../even/events.js";

const promptText = process.argv.slice(2).join(" ") || "Say hello in exactly one word.";

const provider = createPiProvider(
  (sessionId, msg: EvenMessage) => {
    const tag = msg.type.padEnd(18);
    let extra = "";
    if (msg.type === "text_delta") extra = JSON.stringify(msg.text);
    else if (msg.type === "status") extra = msg.state;
    else if (msg.type === "tool_start") extra = msg.name;
    else if (msg.type === "tool_end") extra = msg.summary;
    else if (msg.type === "permission_request") extra = `${msg.toolName} :: ${msg.detail}`;
    else if (msg.type === "user_question") extra = msg.questions[0]?.question ?? "";
    else if (msg.type === "result")
      extra = `success=${msg.success} ${msg.durationMs}ms turns=${msg.turns} tok=${msg.inputTokens}/${msg.outputTokens} $${msg.costUsd.toFixed(4)}`;
    else if (msg.type === "running_stats") extra = `${msg.durationMs}ms tok=${msg.inputTokens}/${msg.outputTokens}`;
    else if (msg.type === "error") extra = msg.message;
    else if (msg.type === "notification") extra = `${msg.title}: ${msg.message}`;
    else extra = JSON.stringify(msg).slice(0, 120);
    console.log(`[${(sessionId || "—").slice(0, 8)}] ${tag} ${extra}`);
  },
  { cwd: process.cwd() },
);

console.error(`> prompting: ${promptText}\n`);
const { sessionId } = await provider.prompt(undefined, promptText);
console.error(`> session: ${sessionId}\n`);

// Let it run, then exit.
setTimeout(() => {
  console.error("\n> probe timeout, exiting");
  process.exit(0);
}, 60_000);

// Exit shortly after a result arrives — re-wrap emit isn't trivial here, so the
// timeout is the backstop; for a quick probe just Ctrl-C once you see `result`.
