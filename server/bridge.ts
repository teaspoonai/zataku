import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// The command bridge: the app's commands as tools for the agent. A page can't be an MCP server,
// so this runs beside it (in the dev server, or any node server) and relays:
//
//   agent ── MCP (streamable HTTP, /zataku/mcp) ── bridge ── server-sent events ── the open page
//
//   page   -> GET  /zataku/bridge/events?page=…     its stream: {type:"run", call, id, args}
//          -> POST /zataku/bridge/commands?page=…   the commands the agent may run, when they change
//          -> POST /zataku/bridge/result?call=…     {ok, result | error}
//   agent  -> tools  list_commands                  what the app can do now
//                    run_command {id, args}         do it; answers with what the command returned
//
// Only commands a plugin marked for the agent are ever listed or run (the page decides; the
// bridge only carries). With several pages open, /zataku/mcp acts on the one that connected last,
// and /zataku/mcp?page=<id> on that page alone: a page hands that address to an agent it starts
// itself (an ACP agent), so the agent works on the page that is talking to it. A page names
// itself, so the address stays the same when its event stream reconnects.
// Whoever can reach this endpoint can run those commands, so keep it on a network you trust:
// agents on another machine reach it at the dev server's address (vite --host).

interface CommandInfo {
  id: string;
  title: string;
  description: string;
  input?: unknown;
}
interface Page {
  id: string;
  res: ServerResponse;
  commands: CommandInfo[];
}

// long enough for the user to answer, when a command asks them first (a screenshot)
const RUN_TIMEOUT_MS = 120_000;
// a result can be a picture
const RESULT_LIMIT = 12 * 1024 * 1024;
const PAGE_ID = /^[A-Za-z0-9-]{8,64}$/;

export function commandBridge() {
  const pages: Page[] = [];
  const calls = new Map<
    string,
    (outcome: { ok: boolean; result?: unknown; error?: string }) => void
  >();
  const current = (id: string | null) => (id ? pages.find((p) => p.id === id) : pages.at(-1));
  const closed = (id: string | null) =>
    id ? "That page of the app has been closed." : "The app isn't open anywhere right now.";

  const text = (t: string, isError = false) => ({
    content: [{ type: "text" as const, text: t }],
    ...(isError ? { isError: true } : {}),
  });
  const build = (pageId: string | null) => {
    const server = new McpServer(
      { name: "zataku-app", version: "1.0.0" },
      {
        instructions:
          "These tools act on the app the user has open in front of them. list_commands says what it can do right now; run_command does one of those things.",
      },
    );
    server.registerTool(
      "list_commands",
      {
        title: "List app commands",
        description:
          "What the app the user is looking at can be asked to do right now: each command's id, what it does, and its arguments.",
      },
      async () => {
        const page = current(pageId);
        if (!page) return text(closed(pageId), true);
        return text(JSON.stringify(page.commands, null, 1));
      },
    );
    server.registerTool(
      "run_command",
      {
        title: "Run an app command",
        description:
          "Do something in the app the user is looking at. Use an id from list_commands, with the arguments it names.",
        inputSchema: {
          id: z.string().describe("a command id from list_commands"),
          args: z.record(z.string(), z.unknown()).optional().describe("the command's arguments"),
        },
      },
      async ({ id, args }) => {
        const page = current(pageId);
        if (!page) return text(closed(pageId), true);
        if (!page.commands.some((c) => c.id === id))
          return text(`No command "${id}". list_commands says what there is.`, true);
        const call = randomUUID();
        const outcome = await new Promise<{ ok: boolean; result?: unknown; error?: string }>(
          (resolve) => {
            const timer = setTimeout(() => {
              calls.delete(call);
              resolve({ ok: false, error: "the app didn't answer" });
            }, RUN_TIMEOUT_MS);
            calls.set(call, (o) => {
              clearTimeout(timer);
              calls.delete(call);
              resolve(o);
            });
            page.res.write(
              `data: ${JSON.stringify({ type: "run", call, id, args: args ?? {} })}\n\n`,
            );
          },
        );
        if (!outcome.ok) return text(outcome.error ?? "It failed.", true);
        // a command that answers with a picture: {type: "image", data, mimeType, text?}
        const r = outcome.result as
          { type?: unknown; data?: unknown; mimeType?: unknown; text?: unknown } | null | undefined;
        if (r && r.type === "image" && typeof r.data === "string" && typeof r.mimeType === "string")
          return {
            content: [
              { type: "image" as const, data: r.data, mimeType: r.mimeType },
              ...(typeof r.text === "string" ? [{ type: "text" as const, text: r.text }] : []),
            ],
          };
        return text(
          typeof outcome.result === "string"
            ? outcome.result
            : outcome.result === undefined || outcome.result === null
              ? "Done."
              : JSON.stringify(outcome.result),
        );
      },
    );
    return server;
  };
  // one handler for "the page that connected last", and one for each page by name
  const handlers = new Map<string, ReturnType<typeof createMcpHandler>>();
  const handlerFor = (pageId: string | null) => {
    let handler = handlers.get(pageId ?? "");
    if (!handler) handlers.set(pageId ?? "", (handler = createMcpHandler(() => build(pageId))));
    return handler;
  };
  const mcp = (request: Request) =>
    handlerFor(new URL(request.url).searchParams.get("page")).fetch(request);

  const body = async (req: IncomingMessage, limit = 256 * 1024) => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > limit) throw new Error("too large");
      chunks.push(c as Buffer);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
  };

  /** the page's side: mount at /zataku/bridge */
  const page = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? "/", "http://bridge"); // throws on a malformed address
      if (req.method === "GET" && url.pathname === "/events") {
        const named = url.searchParams.get("page") ?? "";
        const id = PAGE_ID.test(named) ? named : randomUUID();
        for (const old of pages.filter((p) => p.id === id)) old.res.end(); // it reconnected
        const entry: Page = { id, res, commands: [] };
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          connection: "keep-alive",
        });
        res.write(`data: ${JSON.stringify({ type: "hello", page: entry.id })}\n\n`);
        pages.push(entry);
        const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
        res.on("close", () => {
          clearInterval(ping);
          const i = pages.indexOf(entry);
          if (i >= 0) pages.splice(i, 1);
          if (!pages.some((p) => p.id === id)) handlers.delete(id);
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/commands") {
        const entry = pages.find((p) => p.id === url.searchParams.get("page"));
        const list = await body(req);
        if (!entry || !Array.isArray(list)) {
          res.writeHead(404).end();
          return;
        }
        entry.commands = list
          .filter((c) => c && typeof c.id === "string" && typeof c.title === "string")
          .slice(0, 200);
        res.writeHead(204).end();
        return;
      }
      if (req.method === "POST" && url.pathname === "/result") {
        const done = calls.get(url.searchParams.get("call") ?? "");
        const outcome = await body(req, RESULT_LIMIT);
        if (!done) {
          res.writeHead(404).end();
          return;
        }
        done({
          ok: outcome?.ok === true,
          result: outcome?.result,
          error: typeof outcome?.error === "string" ? outcome.error : undefined,
        });
        res.writeHead(204).end();
        return;
      }
      res.writeHead(404).end();
    } catch (e) {
      if (!res.headersSent) res.writeHead(400);
      res.end(String(e));
    }
  };

  return { mcp, page };
}
