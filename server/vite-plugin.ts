import type { IncomingMessage, ServerResponse, Server as HttpServer } from "node:http";
import type { Plugin } from "vite";
import { startSandbox } from "./sandbox";
import { commandBridge } from "./bridge";
import { acpRelay, type AcpRelayOptions } from "./acp";

// What runs beside the dev and preview servers: the app sandbox on its own port, and (with
// `demo`) the demo MCP server at /demo/mcp, (with `bridge`) the command bridge, and (with `acp`)
// the ACP relay that starts the agents it names. The sandbox's port reaches the page as
// `__ZATAKU_SANDBOX_PORT__`.

export interface ZatakuOptions {
  /** the sandbox listener's port (default: the page's port plus one, as fixed in the config) */
  sandboxPort: number;
  /** mount examples/demo-server.ts at /demo/mcp */
  demo?: boolean;
  /** the command bridge (server/bridge.ts): the app's commands as MCP tools at /zataku/mcp */
  bridge?: boolean;
  /** the ACP relay (server/acp.ts): these agents, started for the page at /zataku/acp */
  acp?: AcpRelayOptions;
}

export function zataku(opts: ZatakuOptions): Plugin {
  const origins = (port: number) => [`http://localhost:${port}`, `http://127.0.0.1:${port}`];
  const start = async (
    port: number,
    use: (path: string, fn: (req: IncomingMessage, res: ServerResponse) => void) => void,
    http: HttpServer | null | undefined,
  ) => {
    // the listeners on ports of their own outlive a restart of the dev server (Vite restarts it,
    // with this plugin made anew, when the config or a file it imports changes): start them once
    if (once(`sandbox:${opts.sandboxPort}`)) {
      const sandbox = startSandbox({ port: opts.sandboxPort, hostOrigins: origins(port) });
      sandbox.on("error", (e) =>
        console.error(
          `[zataku] the app sandbox couldn't start on port ${opts.sandboxPort}: ${e.message}`,
        ),
      );
    }
    // ZATAKU_MOCK_GATEWAY=<port>: a stand-in OpenClaw gateway for the end-to-end test
    const mock = Number(process.env.ZATAKU_MOCK_GATEWAY);
    if (mock && once(`mock-gateway:${mock}`)) {
      const { startMockGateway } = await import("../tests/mock-gateway");
      startMockGateway(mock, origins(port));
    }
    if (opts.bridge) {
      const bridge = commandBridge();
      use("/zataku/mcp", (req, res) => void serve(bridge.mcp, req, res));
      use("/zataku/bridge", (req, res) => void bridge.page(req, res));
    }
    if (opts.acp) {
      const relay = acpRelay(opts.acp);
      use("/zataku/acp", relay.list);
      http?.on("upgrade", (req, socket, head) => void relay.upgrade(req, socket, head));
      http?.on("close", relay.close);
      if (!http) console.warn("[zataku] the ACP relay needs the server's own HTTP server");
    }
    if (opts.demo) {
      const { demoMcp } = await import("../examples/demo-server");
      const handler = demoMcp();
      use("/demo/mcp", (req, res) => void serve(handler.fetch, req, res));
    }
  };
  return {
    name: "zataku",
    config: () => ({ define: { __ZATAKU_SANDBOX_PORT__: JSON.stringify(opts.sandboxPort) } }),
    async configureServer(server) {
      await start(
        server.config.server.port ?? 5173,
        (p, fn) => server.middlewares.use(p, fn),
        server.httpServer as HttpServer | null,
      );
    },
    async configurePreviewServer(server) {
      await start(
        server.config.preview.port ?? 4173,
        (p, fn) => server.middlewares.use(p, fn),
        server.httpServer as HttpServer | null,
      );
    },
  };
}

/** true the first time this process asks for `what` */
function once(what: string): boolean {
  const g = globalThis as { __zatakuStarted?: Set<string> };
  const started = (g.__zatakuStarted ??= new Set());
  if (started.has(what)) return false;
  started.add(what);
  return true;
}

/** a node request through a fetch-style handler */
async function serve(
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
