import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";

// A small MCP server with one app, to try the host against without an agent or a model:
//   show_counter   opens the counter app (a tool with a ui:// resource)
//   increment      called by the app's button (visible to the app only)
//   roll_dice      a plain tool with no app
// The app's HTML speaks the MCP Apps protocol by hand (no SDK), so it also shows what a view has
// to do: ui/initialize, then listen for the tool's input and result.

const COUNTER_URI = "ui://demo/counter.html";

const COUNTER_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark">
<style>
  /* the host's look, through the style variables it gives (MCP Apps); the fallbacks are for a host that gives none */
  body { margin: 0; padding: 14px; font: 14px/1.4 var(--font-sans, system-ui, sans-serif); color: var(--color-text-primary, CanvasText); background: var(--color-background-primary, transparent); }
  #count { font-size: 40px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
  button { font: inherit; padding: 6px 12px; border-radius: 8px; border: 1px solid var(--color-border-primary, color-mix(in srgb, currentColor 30%, transparent)); background: var(--color-background-secondary, transparent); color: inherit; cursor: pointer; }
  button:focus-visible { outline: 2px solid var(--color-ring-primary, Highlight); outline-offset: 1px; }
  #where { color: var(--color-text-secondary, GrayText); font-size: 12px; margin-top: 10px; }
</style></head>
<body>
  <div id="count">–</div>
  <div class="row">
    <button id="plus">+1</button>
    <button id="tell">Tell the agent</button>
    <button id="say">Say it in the chat</button>
    <button id="mode">Own window</button>
  </div>
  <div id="where"></div>
<script>
  let nextId = 1, count = 0, mode = "inline";
  const pending = new Map();
  const send = (msg) => window.parent.postMessage({ jsonrpc: "2.0", ...msg }, "*");
  const request = (method, params) => new Promise((resolve, reject) => { const id = nextId++; pending.set(id, { resolve, reject }); send({ id, method, params }); });
  const notify = (method, params) => send({ method, params });
  const look = (ctx) => {
    if (ctx?.theme) document.documentElement.style.colorScheme = ctx.theme;
    for (const [name, value] of Object.entries(ctx?.styles?.variables ?? {})) if (typeof value === "string") document.documentElement.style.setProperty(name, value);
  };
  const show = () => {
    document.getElementById("count").textContent = String(count);
    document.getElementById("where").textContent = "Shown " + mode + ".";
    document.getElementById("mode").textContent = mode === "inline" ? "Own window" : "Back inline";
    notify("ui/notifications/size-changed", { height: document.documentElement.scrollHeight });
  };
  window.addEventListener("message", (e) => {
    const m = e.data;
    if (!m || m.jsonrpc !== "2.0") return;
    if (m.id !== undefined && !m.method) { const p = pending.get(m.id); pending.delete(m.id); if (p) (m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result)); return; }
    if (m.method === "ui/notifications/tool-input") { count = Number(m.params?.arguments?.start) || 0; show(); }
    else if (m.method === "ui/notifications/tool-result") { const c = m.params?.structuredContent?.count; if (typeof c === "number") { count = c; show(); } }
    else if (m.method === "ui/notifications/host-context-changed") { look(m.params); if (m.params?.displayMode) { mode = m.params.displayMode; show(); } }
    else if (m.method === "ui/resource-teardown") send({ id: m.id, result: {} });
    else if (m.method === "ping") send({ id: m.id, result: {} });
  });
  document.getElementById("plus").onclick = async () => {
    const r = await request("tools/call", { name: "increment", arguments: { count } });
    count = r.structuredContent.count; show();
  };
  document.getElementById("tell").onclick = () => request("ui/update-model-context", { content: [{ type: "text", text: "The counter is at " + count + "." }] });
  document.getElementById("say").onclick = () => request("ui/message", { role: "user", content: [{ type: "text", text: "The counter is at " + count + "." }] });
  document.getElementById("mode").onclick = async () => { const r = await request("ui/request-display-mode", { mode: mode === "inline" ? "pip" : "inline" }); mode = r.mode; show(); };
  request("ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: "counter", version: "1.0.0" }, appCapabilities: { availableDisplayModes: ["inline", "pip", "fullscreen"] } })
    .then((r) => { look(r.hostContext); mode = r.hostContext?.displayMode || mode; notify("ui/notifications/initialized", {}); show(); });
</script></body></html>`;

function build() {
  const server = new McpServer(
    { name: "zataku-demo", version: "1.0.0" },
    { instructions: "A demo: show_counter opens a small counter app; roll_dice rolls dice." },
  );
  registerAppResource(
    server,
    "Counter",
    COUNTER_URI,
    { description: "A counter with a button" },
    async () => ({
      contents: [{ uri: COUNTER_URI, mimeType: RESOURCE_MIME_TYPE, text: COUNTER_HTML }],
    }),
  );
  registerAppTool(
    server,
    "show_counter",
    {
      title: "Counter",
      description: "Show a counter the user can press, starting at a number.",
      inputSchema: { start: z.number().int().optional().describe("where it starts, default 0") },
      _meta: { ui: { resourceUri: COUNTER_URI } },
    },
    async ({ start }) => ({
      content: [{ type: "text", text: `The counter is shown, at ${start ?? 0}.` }],
      structuredContent: { count: start ?? 0 },
    }),
  );
  registerAppTool(
    server,
    "increment",
    {
      description: "Add one to the counter (called by the counter app).",
      inputSchema: { count: z.number().int() },
      _meta: { ui: { resourceUri: COUNTER_URI, visibility: ["app"] } },
    },
    async ({ count }) => ({
      content: [{ type: "text", text: String(count + 1) }],
      structuredContent: { count: count + 1 },
    }),
  );
  server.registerTool(
    "roll_dice",
    {
      title: "Roll dice",
      description: "Roll some six-sided dice.",
      inputSchema: { dice: z.number().int().min(1).max(10).optional() },
    },
    async ({ dice }) => {
      const rolls = Array.from({ length: dice ?? 1 }, () => 1 + Math.floor(Math.random() * 6));
      return { content: [{ type: "text", text: `Rolled ${rolls.join(", ")}.` }] };
    },
  );
  return server;
}

/** the demo server as a fetch-style handler (mounted by the dev server at /demo/mcp) */
export function demoMcp() {
  return createMcpHandler(() => build());
}
