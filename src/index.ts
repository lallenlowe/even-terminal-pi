// even-terminal-pi — a pi provider for @evenrealities/even-terminal.
//
// Wiring into even-terminal (which has a hardcoded provider registry in
// dist/routes/core.js) is done in a thin fork:
//
//   import { createPiProvider } from "even-terminal-pi";
//   const piProvider = createPiProvider(emit, { model: "anthropic/claude-..." });
//   const providerRegistry = { claude, codex, pi: piProvider };
//   // ...and add "pi" to SUPPORTED_PROVIDERS in session.ts
//
// Everything pi-specific lives here so the fork stays minimal.

export { createPiProvider, type PiProviderConfig } from "./even/provider.js";
export { createRemotePiProvider, type RemotePiProviderConfig } from "./even/remote-provider.js";
export { RemotePiChannel, type RemotePiChannelOptions } from "./remote/channel.js";
export {
  PROVIDER_NAME,
  type Emit,
  type EvenMessage,
  type EvenProvider,
  type ProviderDecision,
  type SessionState,
} from "./even/events.js";
export { PiSession } from "./even/session.js";
export { PiRpcClient, type PiRpcClientOptions } from "./rpc/client.js";
export { summarizePiToolCall } from "./even/summarize.js";
export { startServer, type ServerOptions } from "./server/server.js";
export { emit } from "./server/bus.js";
