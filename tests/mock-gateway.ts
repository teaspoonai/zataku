import http from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { sandboxPage } from "../server/sandbox";
import { buildCsp } from "../src/apps/sandbox";

// A stand-in for an OpenClaw gateway, for the end-to-end test of the OpenClaw plugin: it speaks
// just enough of the gateway's WebSocket protocol (as read from OpenClaw's source) for a chat
// turn, the session list, and one MCP App view. It checks the plugin against that reading of the
// protocol; it is no substitute for a run against a real gateway.
//   "hello"         -> a reply streamed in two deltas
//   "show the app"  -> a tool result with an MCP App preview, then a reply
// The app sandbox is on `port + 1`, at /mcp-app-sandbox, as a gateway's is.

const APP_HTML = `<!doctype html><html><body><div id="out">…</div><button id="call">call</button><script>
let id = 1; const pending = new Map();
const send = (m) => parent.postMessage({ jsonrpc: "2.0", ...m }, "*");
const request = (method, params) => new Promise((res) => { pending.set(id, res); send({ id: id++, method, params }); });
addEventListener("message", (e) => { const m = e.data; if (!m || m.jsonrpc !== "2.0") return;
  if (m.id !== undefined && !m.method) { pending.get(m.id)?.(m.result); return; }
  if (m.method === "ui/notifications/tool-result") document.getElementById("out").textContent = m.params.structuredContent.greeting;
  if (m.method === "ui/resource-teardown") send({ id: m.id, result: {} }); });
document.getElementById("call").onclick = async () => { const r = await request("tools/call", { name: "echo", arguments: { text: "pong" } }); document.getElementById("out").textContent = r.structuredContent.text; };
request("ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: "mock", version: "1" }, appCapabilities: {} }).then(() => send({ method: "ui/notifications/initialized", params: {} }));
</script></body></html>`;

export function startMockGateway(port: number, hostOrigins: string[]) {
  let history: Record<string, unknown>[] = [];
  let views = 0;
  const wss = new WebSocketServer({ port, host: "127.0.0.1" });
  wss.on("connection", (ws: WebSocket) => {
    const event = (name: string, payload: unknown) =>
      ws.send(JSON.stringify({ type: "event", event: name, payload }));
    const ok = (id: string, payload: unknown = {}) =>
      ws.send(JSON.stringify({ type: "res", id, ok: true, payload }));
    const fail = (id: string, message: string) =>
      ws.send(
        JSON.stringify({ type: "res", id, ok: false, error: { code: "INVALID_REQUEST", message } }),
      );
    history = []; // each connection is a test run of its own: a fresh conversation
    event("connect.challenge", { nonce: "n-1", ts: Date.now() });
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw)) as {
        id: string;
        method: string;
        params?: Record<string, any>;
      };
      const p = m.params ?? {};
      switch (m.method) {
        case "connect":
          if (!p.device?.signature || p.minProtocol !== 4) return fail(m.id, "bad connect");
          return ok(m.id, {
            server: { version: "mock" },
            auth: { deviceToken: "device-token", scopes: p.scopes },
            policy: { tickIntervalMs: 0 },
          });
        case "chat.history":
          return ok(m.id, { messages: history });
        case "sessions.messages.subscribe":
        case "sessions.messages.unsubscribe":
        case "sessions.subscribe":
          return ok(m.id);
        case "sessions.list":
          return ok(m.id, {
            sessions: [
              {
                key: "agent:main:main",
                isMain: true,
                updatedAt: Date.now(),
                lastMessagePreview: "hello",
              },
            ],
            hasMore: false,
          });
        case "chat.send": {
          const runId = p.idempotencyKey,
            sessionKey = "agent:main:main";
          history.push({
            role: "user",
            content: [{ type: "text", text: p.message }],
            timestamp: Date.now(),
          });
          ok(m.id, { runId, status: "started" });
          const chat = (payload: Record<string, unknown>) =>
            event("chat", { runId, sessionKey, ...payload });
          const reply = (text: string) => {
            const half = Math.ceil(text.length / 2);
            chat({ state: "delta", deltaText: text.slice(0, half) });
            chat({ state: "delta", deltaText: text.slice(half) });
            const message = {
              role: "assistant",
              content: [{ type: "text", text }],
              timestamp: Date.now(),
            };
            history.push(message);
            event("session.message", { sessionKey, runId, message });
            chat({ state: "final", message });
          };
          setTimeout(() => {
            if (/app/.test(p.message)) {
              const viewId = `mcp-app-${++views}`; // a view of its own per tool call, as a gateway gives
              const tool = {
                role: "toolResult",
                toolName: "greet",
                timestamp: Date.now(),
                content: [{ type: "text", text: "shown" }],
                details: {
                  mcpAppPreview: {
                    kind: "canvas",
                    view: { id: viewId, title: "Greeting" },
                    presentation: {
                      target: "assistant_message",
                      title: "Greeting",
                      preferred_height: 200,
                    },
                    mcpApp: {
                      viewId,
                      serverName: "mock",
                      toolName: "greet",
                      uiResourceUri: "ui://mock/greet.html",
                    },
                  },
                },
              };
              history.push(tool);
              event("session.message", {
                sessionKey,
                runId,
                message: { role: "assistant", content: [{ type: "toolCall", name: "greet" }] },
              });
              reply("Here it is.");
            } else reply("Hello from the mock gateway.");
          }, 50);
          return;
        }
        case "mcp.app.view":
          if (
            !/^mcp-app-\d+$/.test(String(p.viewId)) ||
            Number(String(p.viewId).slice(8)) > views ||
            !p.sessionKey
          )
            return fail(m.id, "MCP App view expired or is not authorized for this session");
          return ok(m.id, {
            sandboxUrl: "/mcp-app-sandbox",
            sandboxPort: port + 1,
            html: APP_HTML,
            toolInput: {},
            toolResult: {
              content: [{ type: "text", text: "shown" }],
              structuredContent: { greeting: "hi from the tool" },
            },
          });
        case "mcp.app.callTool":
          return ok(m.id, {
            content: [{ type: "text", text: String(p.arguments?.text) }],
            structuredContent: { text: p.arguments?.text },
          });
        default:
          return fail(m.id, `unknown method: ${m.method}`);
      }
    });
  });
  const page = sandboxPage(hostOrigins);
  const sandbox = http.createServer((req, res) => {
    if (new URL(req.url ?? "/", "http://x").pathname !== "/mcp-app-sandbox") {
      res.writeHead(404).end();
      return;
    }
    res
      .writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": buildCsp(undefined),
      })
      .end(page);
  });
  sandbox.listen(port + 1, "127.0.0.1");
  return {
    close: () => {
      wss.close();
      sandbox.close();
    },
  };
}
