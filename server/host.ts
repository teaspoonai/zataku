import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { startSandbox } from "./sandbox";
import { commandBridge } from "./bridge";
import { acpRelay, type AcpRelayOptions } from "./acp";

// The server side of a zataku app, for any Node HTTP server: the Vite dev server mounts it
// (vite-plugin.ts), and so does the standalone server (main.ts), and so would a desktop app's
// main process. It is
//   the app sandbox      MCP Apps and widgets, on a port (an origin) of its own
//   the command bridge   the app's commands as MCP tools: /zataku/mcp, /zataku/bridge
//   the ACP relay        the ACP agents in the config, started for the page: /zataku/acp
//   the demo MCP server  /demo/mcp, for the example app

export interface HostConfig {
  /** the command bridge (server/bridge.ts) */
  bridge?: boolean;
  /** the ACP relay (server/acp.ts) and the agents it may start */
  acp?: AcpRelayOptions;
  /** examples/demo-server.ts at /demo/mcp */
  demo?: boolean;
}

export interface HostOptions extends HostConfig {
  /** the app sandbox's listener; leave out when another one serves it */
  sandbox?: {
    port: number;
    /** the interface it listens on (default 127.0.0.1) */
    host?: string;
    /** the page origins that may embed it */
    hostOrigins: string[];
  };
}

export interface Host {
  /** a request for one of ours: handled, and true; otherwise false, untouched */
  handle(req: IncomingMessage, res: ServerResponse): boolean;
  /** an HTTP upgrade (a WebSocket) for one of ours: handled, and true */
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  /** stop what it started (the agents, the sandbox) */
  close(): void;
}

type Route = (req: IncomingMessage, res: ServerResponse) => void;

export async function createHost(opts: HostOptions): Promise<Host> {
  const routes: [string, Route][] = [];
  const closers: (() => void)[] = [];
  let upgrade: Host["upgrade"] = () => false;

  // a listener on a port of its own outlives a restart of the dev server (Vite restarts it, with
  // the plugin made anew, when the config or a file it imports changes): it is started once
  if (opts.sandbox && once(`sandbox:${opts.sandbox.port}`)) {
    const { port, host, hostOrigins } = opts.sandbox;
    const sandbox = startSandbox({ port, hostOrigins, ...(host ? { host } : {}) });
    sandbox.on("error", (e) =>
      console.error(`[zataku] the app sandbox couldn't start on port ${port}: ${e.message}`),
    );
  }
  if (opts.bridge) {
    const bridge = commandBridge();
    routes.push(["/zataku/mcp", (req, res) => void fetchStyle(bridge.mcp, req, res)]);
    routes.push(["/zataku/bridge", (req, res) => void bridge.page(req, res)]);
  }
  if (opts.acp) {
    const relay = acpRelay(opts.acp);
    routes.push(["/zataku/acp", relay.list]);
    upgrade = relay.upgrade;
    closers.push(relay.close);
  }
  if (opts.demo) {
    const { demoMcp } = await import("../examples/demo-server");
    const handler = demoMcp();
    routes.push(["/demo/mcp", (req, res) => void fetchStyle(handler.fetch, req, res)]);
  }

  return {
    handle(req, res) {
      const url = req.url ?? "/";
      const path = url.split("?")[0]!;
      for (const [prefix, route] of routes) {
        if (path !== prefix && !path.startsWith(`${prefix}/`)) continue;
        // as a mounted handler sees it: the path below the prefix, the whole one kept
        const r = req as IncomingMessage & { originalUrl?: string };
        r.originalUrl ??= url;
        const rest = url.slice(prefix.length);
        req.url = rest.startsWith("/") ? rest : `/${rest}`;
        route(req, res);
        return true;
      }
      return false;
    },
    upgrade: (req, socket, head) => upgrade(req, socket, head),
    close() {
      for (const close of closers.splice(0)) close();
    },
  };
}

/** the origins a page served on this port is reached at, on this machine */
export function localOrigins(port: number, protocol = "http"): string[] {
  return [`${protocol}://localhost:${port}`, `${protocol}://127.0.0.1:${port}`];
}

/** true the first time this process asks for `what` */
export function once(what: string): boolean {
  const g = globalThis as { __zatakuStarted?: Set<string> };
  const started = (g.__zatakuStarted ??= new Set());
  if (started.has(what)) return false;
  started.add(what);
  return true;
}

/** a node request through a fetch-style handler */
async function fetchStyle(
  handle: (request: Request) => Promise<Response>,
  req: IncomingMessage,
  res: ServerResponse,
) {
  try {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers))
      if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks);
    const original =
      (req as IncomingMessage & { originalUrl?: string }).originalUrl ?? req.url ?? "/";
    const response = await handle(
      new Request(new URL(original, `http://${req.headers.host ?? "localhost"}`), {
        ...(req.method === undefined ? {} : { method: req.method }),
        headers,
        ...(body === undefined ? {} : { body }),
      }),
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body)
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>)
        res.write(chunk);
    res.end();
  } catch (e) {
    if (!res.headersSent) res.writeHead(500);
    res.end(String(e));
  }
}
