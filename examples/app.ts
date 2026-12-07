import "../src/styles.css";
import { createShell, chat, agentCommands } from "../src";
import { openclaw } from "../plugins/openclaw";
import { mcpBench } from "../plugins/mcp-bench";
import { bundledThemes } from "../themes";

// The example app: the shell, the chat, and two agents to pick between: an OpenClaw gateway,
// and the MCP bench pointed at the demo server the dev server mounts (examples/demo-server.ts).
// An app of your own is this file with your plugins added: a backdrop, panels, another agent.

const shell = createShell(document.getElementById("app")!);
for (const theme of bundledThemes) shell.themes.add(theme);
// agentCommands: the app's commands as tools, at /zataku/mcp. The bench connects to it too, so
// you can run them as an agent would: run_command {"id": "panels.open", "args": {"panel": "settings"}}
await shell.use(
  chat(),
  agentCommands(),
  mcpBench({ servers: ["/demo/mcp", "/zataku/mcp"] }),
  openclaw(),
);
shell.start();

// for the console and the tests
Object.assign(window, { zataku: shell });
