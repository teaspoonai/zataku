import { defineConfig } from "vite";
import { zataku } from "./server/vite-plugin";
import type { ServerConfig } from "./server/server";
import settings from "./zataku.config.json" with { type: "json" };

// The dev server runs what the standalone server does (npm start), from the same settings,
// zataku.config.json: the command bridge, the demo MCP server, and the ACP agents it can start
// (each a command that speaks ACP over stdio; picking one in the chat starts it).
const config = settings as ServerConfig;
const PORT = Number(process.env.PORT) || config.port || 5273;

const agents = { ...config.acp?.agents };
// ZATAKU_MOCK_ACP=1: stand-in agents for the end-to-end test (one takes MCP servers only as commands)
if (process.env.ZATAKU_MOCK_ACP) {
  agents.mock = {
    name: "Mock agent",
    command: process.execPath,
    args: ["tests/mock-acp-agent.mjs"],
  };
  agents["mock-stdio"] = {
    name: "Mock agent (stdio MCP)",
    command: process.execPath,
    args: ["tests/mock-acp-agent.mjs", "--no-http"],
  };
}

export default defineConfig({
  server: { port: PORT, strictPort: true },
  preview: { port: PORT, strictPort: true },
  plugins: [
    zataku({
      sandboxPort: config.sandboxPort ?? PORT + 1,
      ...(config.bridge === undefined ? {} : { bridge: config.bridge }),
      ...(config.demo === undefined ? {} : { demo: config.demo }),
      acp: { agents },
    }),
  ],
});
