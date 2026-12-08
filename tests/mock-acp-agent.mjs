// A stand-in ACP agent for the end-to-end test of the ACP plugin, over stdio as a real one runs.
// It does what a turn can hold, depending on what it is told:
//   "hello"            thinks (a word at a time), then a reply streamed in two chunks
//   "plan"             a plan, a tool call that runs and finishes, the plan done, "Done."
//   "ask"              a tool call it asks permission for; replies with the answer
//   "slow"             streams until it is cancelled
//   "context"          says back what the app told it with the prompt
//   "open settings"    calls the app's commands (the MCP server it was given): opens Settings on
//                      the left, and replies with what the app said
//   "layout"           asks the app for its layout, and replies with it
//   "widget"           shows a widget (widgets.show)
//   "where"            says the folder its session works in
//   "screenshot"       takes a picture of the chat (screen.capture), and says what it got
// Sessions are kept in a file, so one comes back (session/load, session/list) after the page is
// reloaded and this process started again.
import { Readable, Writable } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agent, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

// --no-http: it takes MCP servers only as commands to run, as some agents do (Hermes)
const HTTP = !process.argv.includes("--no-http");

const STATE = process.env.ZATAKU_MOCK_ACP_STATE ?? path.join(os.tmpdir(), "zataku-mock-acp.json");
const load = () => {
  try {
    return JSON.parse(fs.readFileSync(STATE, "utf8"));
  } catch {
    return {};
  }
};
const save = (all) => fs.writeFileSync(STATE, JSON.stringify(all));
const sessions = load();
const servers = new Map(); // session -> the MCP servers it was given
const cancelled = new Set();
/** the plan the "plan" turn shows, before and after */
const entries = (done) => [
  {
    content: "Read the notes",
    priority: "high",
    status: done ? "completed" : "in_progress",
  },
  {
    content: "Write the summary",
    priority: "medium",
    status: done ? "completed" : "pending",
  },
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const app = agent({ name: "mock-acp-agent" })
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: true,
      mcpCapabilities: { http: HTTP },
      sessionCapabilities: { list: {} },
    },
    agentInfo: { name: "mock-acp-agent", title: "Mock agent", version: "1.0.0" },
    authMethods: [],
  }))
  .onRequest(methods.agent.session.new, ({ params }) => {
    const id = `mock-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    sessions[id] = {
      cwd: params.cwd,
      title: null,
      updatedAt: new Date().toISOString(),
      history: [],
    };
    servers.set(id, params.mcpServers);
    save(sessions);
    return { sessionId: id };
  })
  .onRequest(methods.agent.session.load, async ({ params, client }) => {
    const s = sessions[params.sessionId];
    if (!s) throw new Error("no such session");
    servers.set(params.sessionId, params.mcpServers);
    for (const update of s.history)
      await client.notify(methods.client.session.update, { sessionId: params.sessionId, update });
    return {};
  })
  .onRequest(methods.agent.session.list, ({ params }) => ({
    sessions: Object.entries(sessions)
      .filter(([, s]) => !params.cwd || s.cwd === params.cwd)
      .map(([sessionId, s]) => ({
        sessionId,
        cwd: s.cwd,
        title: s.title,
        updatedAt: s.updatedAt,
      })),
  }))
  .onNotification(methods.agent.session.cancel, ({ params }) => {
    cancelled.add(params.sessionId);
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const sessionId = params.sessionId;
    const s = sessions[sessionId];
    if (!s) throw new Error("no such session");
    cancelled.delete(sessionId);
    const blocks = params.prompt.filter((b) => b.type === "text").map((b) => b.text);
    const said = blocks.at(-1) ?? "";
    const send = async (update, keep = true) => {
      if (keep) s.history.push(update);
      await client.notify(methods.client.session.update, { sessionId, update });
    };
    const text = (t) =>
      send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } });
    s.history.push({ sessionUpdate: "user_message_chunk", content: { type: "text", text: said } });
    if (!s.title) {
      s.title = `Mock: ${said.slice(0, 30)}`;
      await send({ sessionUpdate: "session_info_update", title: s.title }, false);
    }
    /** the app's command, through the MCP server it gave: its text, or all of what came back */
    const tools = async (call, whole = false) => {
      const given = servers.get(sessionId) ?? [];
      const server = given.find((x) => (HTTP ? x.type === "http" : x.command));
      if (!server) return "(I wasn't given the app's tools)";
      const mcp = new Client({ name: "mock-acp-agent", version: "1.0.0" });
      await mcp.connect(
        HTTP
          ? new StreamableHTTPClientTransport(new URL(server.url))
          : new StdioClientTransport({ command: server.command, args: server.args }),
      );
      try {
        const r = await mcp.callTool({ name: "run_command", arguments: call });
        return whole ? r.content : r.content.map((c) => c.text ?? "").join("");
      } finally {
        await mcp.close();
      }
    };
    const lower = said.toLowerCase();
    try {
      if (lower.includes("open settings")) {
        await send({
          sessionUpdate: "tool_call",
          toolCallId: "t-open",
          title: "Open Settings on the left",
          kind: "other",
          status: "in_progress",
          rawInput: { id: "panels.open", args: { panel: "settings", place: "left" } },
        });
        const out = await tools({ id: "panels.open", args: { panel: "settings", place: "left" } });
        await send({
          sessionUpdate: "tool_call_update",
          toolCallId: "t-open",
          status: "completed",
        });
        await text(`The app said: ${out}`);
      } else if (lower.includes("screenshot")) {
        // what an agent that looks gets: the picture, shown with its tool call
        const content = await tools({ id: "screen.capture", args: { target: "chat" } }, true);
        const image = content.find((c) => c.type === "image");
        await send({
          sessionUpdate: "tool_call",
          toolCallId: "t-shot",
          title: "Look at the chat",
          kind: "read",
          status: "completed",
          content: content.map((c) => ({ type: "content", content: c })),
        });
        await text(
          image
            ? `I saw a ${image.mimeType} of ${image.data.length} characters: ${content.find((c) => c.type === "text")?.text}`
            : `No picture: ${content.map((c) => c.text ?? "").join("")}`,
        );
      } else if (lower.includes("where")) {
        await text(`I work in ${s.cwd}`);
      } else if (lower.includes("widget")) {
        const out = await tools({
          id: "widgets.show",
          args: {
            id: "mock",
            title: "Mock widget",
            html: '<p id="mockw">made by the mock agent</p>',
          },
        });
        await text(`The app said: ${out}`);
      } else if (lower.includes("layout")) {
        const out = await tools({ id: "panels.layout" });
        await text(`Layout: ${out}`);
      } else if (lower.includes("plan")) {
        await send({ sessionUpdate: "plan", entries: entries(false) });
        await send({
          sessionUpdate: "tool_call",
          toolCallId: "t-read",
          title: "Read notes.md",
          kind: "read",
          status: "pending",
          locations: [{ path: "/notes.md", line: 3 }],
        });
        await sleep(100);
        await send({
          sessionUpdate: "tool_call_update",
          toolCallId: "t-read",
          status: "in_progress",
        });
        await sleep(100);
        await send({
          sessionUpdate: "tool_call_update",
          toolCallId: "t-read",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "the notes say hi" } }],
        });
        await send({ sessionUpdate: "plan", entries: entries(true) });
        await text("Done.");
      } else if (lower.includes("ask")) {
        await send({
          sessionUpdate: "tool_call",
          toolCallId: "t-rm",
          title: "Delete old.txt",
          kind: "delete",
          status: "pending",
        });
        const r = await client.request(methods.client.session.requestPermission, {
          sessionId,
          toolCall: { toolCallId: "t-rm", title: "Delete old.txt" },
          options: [
            { optionId: "yes", name: "Allow", kind: "allow_once" },
            { optionId: "no", name: "Reject", kind: "reject_once" },
          ],
        });
        const chose = r.outcome.outcome === "selected" ? r.outcome.optionId : "cancelled";
        await send({
          sessionUpdate: "tool_call_update",
          toolCallId: "t-rm",
          status: chose === "yes" ? "completed" : "failed",
        });
        await text(`You chose: ${chose}`);
      } else if (lower.includes("slow")) {
        for (let i = 0; i < 100 && !cancelled.has(sessionId); i++) {
          await text("tick ");
          await sleep(150);
        }
        if (cancelled.has(sessionId)) return { stopReason: "cancelled" };
      } else if (lower.includes("context")) {
        await text(`Context: ${blocks.length > 1 ? blocks.slice(0, -1).join(" ") : "none"}`);
      } else {
        // thinking streamed a word at a time, as Hermes does: one thought in the log all the same
        for (const word of ["Thinking", " about", " it"])
          await send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: word },
          });
        await text("Hello from ");
        await text("the mock agent.");
      }
      return { stopReason: "end_turn" };
    } finally {
      s.updatedAt = new Date().toISOString();
      save(sessions);
    }
  });

app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
