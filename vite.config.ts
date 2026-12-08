import { defineConfig } from "vite";
import { zataku } from "./server/vite-plugin";
import type { AcpAgentConfig } from "./server/acp";

const PORT = Number(process.env.PORT) || 5273;

// ACP agents the example app can start (the ACP relay, server/acp.ts): each is a command that
// speaks ACP over stdio. Picking one in the chat starts it; it stops when the page goes.
const agents: Record<string, AcpAgentConfig> = {
  claude: {
    name: "Claude Code",
    command: "npx",
    args: ["-y", "@agentclientprotocol/claude-agent-acp"],
  },
};
// ZATAKU_MOCK_ACP=1: a stand-in agent for the end-to-end test
if (process.env.ZATAKU_MOCK_ACP)
  agents.mock = {
    name: "Mock agent",
    command: process.execPath,
    args: ["tests/mock-acp-agent.mjs"],
  };

export default defineConfig({
  server: { port: PORT, strictPort: true },
  preview: { port: PORT, strictPort: true },
  plugins: [zataku({ sandboxPort: PORT + 1, demo: true, bridge: true, acp: { agents } })],
});
