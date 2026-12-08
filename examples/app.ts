import "../src/styles.css";
import { createShell, chat, agentCommands, deskNotes, widgets } from "../src";
import { openclaw } from "../plugins/openclaw";
import { mcpBench } from "../plugins/mcp-bench";
import { acp } from "../plugins/acp";
import { bundledThemes } from "../themes";

// The example app: the shell, the chat, and the agents to pick between: an OpenClaw gateway, the
// MCP bench pointed at the demo server the dev server mounts (examples/demo-server.ts), and the
// ACP agents the dev server can start (vite.config.ts).
// An app of your own is this file with your plugins added: a backdrop, panels, another agent.

const shell = createShell(document.getElementById("app")!);
for (const theme of bundledThemes) shell.themes.add(theme);
// agentCommands: the app's commands as tools, at /zataku/mcp. The bench connects to it too, so
// you can run them as an agent would: run_command {"id": "panels.open", "args": {"panel": "settings"}}
// deskNotes: the agent is told what the user does with the panels. widgets: the agent can show
// small pages it writes (widgets.show).
await shell.use(
  chat(),
  agentCommands(),
  deskNotes(),
  widgets(),
  mcpBench({ servers: ["/demo/mcp", "/zataku/mcp"] }),
  openclaw(),
  acp(),
);
shell.start();

// for the console and the tests
Object.assign(window, { zataku: shell });
