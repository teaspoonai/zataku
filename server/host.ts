import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { isIP } from "node:net";
import os from "node:os";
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
  /** the names this server is reached by, besides addresses, localhost and this machine's own
   *  (".example.com": and every name under it; true: any name, with no protection) */
  hosts?: string[] | true;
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

  const hosts = opts.hosts ?? [];
  return {
    handle(req, res) {
      const url = req.url ?? "/";
      const path = url.split("?")[0]!;
      for (const [prefix, route] of routes) {
        if (path !== prefix && !path.startsWith(`${prefix}/`)) continue;
        if (!knownHost(req.headers.host, hosts)) {
          res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }).end(UNKNOWN_HOST);
          return true;
        }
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
    upgrade(req, socket, head) {
      if (!req.url?.startsWith("/zataku/")) return false;
      // an upgraded socket has no listener of the server's: a reset would end the process
      socket.on("error", () => socket.destroy());
      if (knownHost(req.headers.host, hosts)) return upgrade(req, socket, head);
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return true;
    },
    close() {
      for (const close of closers.splice(0)) close();
    },
  };
}

const UNKNOWN_HOST = "This server isn't known by that name (add it to its origins).";

/** The name a request asked for is one of this server's. A web page elsewhere can point a name of
 *  its own at this machine (DNS rebinding), and is then same-origin with what it finds here: the
 *  agents, the app's commands. An address, localhost and this machine's name can't be used so. */
export function knownHost(host: string | undefined, hosts: readonly string[] | true): boolean {
  if (!host || hosts === true) return true; // no Host: not a browser
  const name = host
    .replace(/:\d+$/, "")
    .replace(/^\[(.*)\]$/, "$1")
    .toLowerCase();
  const own = os.hostname().toLowerCase();
  return (
    isIP(name) !== 0 ||
    name === "localhost" ||
    name.endsWith(".localhost") ||
    name === own ||
    name === `${own}.local` ||
    hosts.some((h) => {
      const known = h.toLowerCase();
      return known.startsWith(".")
        ? name === known.slice(1) || name.endsWith(known)
        : name === known;
    })
  );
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
