import type { IncomingMessage, ServerResponse, Server as HttpServer } from "node:http";
import type { Plugin } from "vite";
import { createHost, localOrigins, once, type HostConfig } from "./host";

// The zataku host (server/host.ts) in the Vite dev and preview servers: the app sandbox on its own
// port, the command bridge, the ACP relay, the demo MCP server, as the options say. The sandbox's
// port reaches the page as `__ZATAKU_SANDBOX_PORT__` (the standalone server, main.ts, tells the
// page at run time instead).

export interface ZatakuOptions extends HostConfig {
  /** the sandbox listener's port (default: the page's port plus one, as fixed in the config) */
  sandboxPort: number;
}

export function zataku(opts: ZatakuOptions): Plugin {
  const start = async (
    port: number,
    use: (fn: (req: IncomingMessage, res: ServerResponse, next: () => void) => void) => void,
    http: HttpServer | null | undefined,
    allowed: string[] | true | undefined,
  ) => {
    const origins = localOrigins(port);
    const host = await createHost({
      ...opts,
      // the names Vite answers to are ours too (over https that is any: a name pointed here by
      // another site has no certificate for it)
      hosts:
        opts.hosts === true || allowed === true
          ? true
          : [...(opts.hosts ?? []), ...(allowed ?? [])],
      sandbox: { port: opts.sandboxPort, hostOrigins: origins },
    });
    use((req, res, next) => {
      if (!host.handle(req, res)) next();
    });
    if (opts.acp && !http)
      console.warn("[zataku] the ACP relay needs the server's own HTTP server");
    http?.on("upgrade", (req, socket, head) => void host.upgrade(req, socket, head));
    http?.on("close", host.close);
    // ZATAKU_MOCK_GATEWAY=<port>: a stand-in OpenClaw gateway for the end-to-end test
    const mock = Number(process.env.ZATAKU_MOCK_GATEWAY);
    if (mock && once(`mock-gateway:${mock}`)) {
      const { startMockGateway } = await import("../tests/mock-gateway");
      startMockGateway(mock, origins);
    }
  };
  return {
    name: "zataku",
    config: () => ({ define: { __ZATAKU_SANDBOX_PORT__: JSON.stringify(opts.sandboxPort) } }),
    async configureServer(server) {
      await start(
        server.config.server.port ?? 5173,
        (fn) => server.middlewares.use(fn),
        server.httpServer as HttpServer | null,
        server.config.server.https ? true : server.config.server.allowedHosts,
      );
    },
    async configurePreviewServer(server) {
      await start(
        server.config.preview.port ?? 4173,
        (fn) => server.middlewares.use(fn),
        server.httpServer as HttpServer | null,
        server.config.preview.https ? true : server.config.preview.allowedHosts,
      );
    },
  };
}
