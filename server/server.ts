import http from "node:http";
import os from "node:os";
import { createHost, localOrigins, type HostConfig } from "./host";
import { staticFiles } from "./static";

// The standalone server: the built app (dist/) and its server side (host.ts) on one port, the
// app sandbox on the next, with no Vite. `npm run build && npm start` runs it (cli.ts reads the
// config); startServer() is the same thing for code: a test, or a desktop app's main process.
//
// The page is told where the sandbox is when it is served (a <meta name="zataku-sandbox"> in
// index.html), so one build runs on any port, or behind a proxy that gives the sandbox an origin
// of its own (`sandboxOrigin`).

export interface ServerConfig extends HostConfig {
  /** the page's port (default 5273) */
  port?: number;
  /** the interface to listen on (default 127.0.0.1: this machine only) */
  host?: string;
  /** the app sandbox's port (default: port + 1) */
  sandboxPort?: number;
  /** where the browser reaches the sandbox, when a proxy puts it elsewhere (default: the page's
   *  host name at sandboxPort) */
  sandboxOrigin?: string;
  /** the addresses the page is reached at besides this machine's own (behind a proxy, a name) */
  origins?: string[];
  /** the built app (default "dist") */
  dir?: string;
}

export interface RunningServer {
  server: http.Server;
  /** where to open the app */
  url: string;
  /** the origins the page may be at (what may embed the sandbox) */
  origins: string[];
  close(): Promise<void>;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);
const ANY = new Set(["0.0.0.0", "::", ""]);

export async function startServer(config: ServerConfig = {}): Promise<RunningServer> {
  const port = config.port ?? 5273;
  const host = config.host ?? "127.0.0.1";
  const sandboxPort = config.sandboxPort ?? port + 1;
  const origins = pageOrigins(port, host, config.origins ?? []);
  const zataku = await createHost({
    ...(config.bridge === undefined ? {} : { bridge: config.bridge }),
    ...(config.acp ? { acp: config.acp } : {}),
    ...(config.demo === undefined ? {} : { demo: config.demo }),
    hosts: config.hosts === true ? true : [...(config.hosts ?? []), ...origins.flatMap(hostName)],
    sandbox: { port: sandboxPort, host, hostOrigins: origins },
  });
  const sandboxAt = config.sandboxOrigin ?? String(sandboxPort);
  const files = staticFiles({
    dir: config.dir ?? "dist",
    page: (html) =>
      html.replace(
        /<\/head>/i,
        `<meta name="zataku-sandbox" content="${escapeAttr(sandboxAt)}" />\n  </head>`,
      ),
  });
  const server = http.createServer((req, res) => {
    if (zataku.handle(req, res) || files(req, res)) return;
    res.writeHead(405, { allow: "GET, HEAD" }).end();
  });
  server.on("upgrade", (req, socket, head) => {
    if (!zataku.upgrade(req, socket, head)) socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const shown = ANY.has(host) ? "localhost" : host.includes(":") ? `[${host}]` : host;
  return {
    server,
    url: `http://${shown}:${port}/`,
    origins,
    close: () =>
      new Promise<void>((resolve) => {
        zataku.close();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** the page's origins: this machine's own names for it, every address it listens on, and any
 *  given (a proxy's) */
export function pageOrigins(port: number, host: string, extra: string[]): string[] {
  const out = new Set(localOrigins(port));
  if (ANY.has(host)) {
    for (const list of Object.values(os.networkInterfaces()))
      for (const a of list ?? [])
        if (a.family === "IPv4" && !a.internal) out.add(`http://${a.address}:${port}`);
    out.add(`http://${os.hostname()}:${port}`);
  } else if (!LOOPBACK.has(host))
    out.add(`http://${host.includes(":") ? `[${host}]` : host}:${port}`);
  for (const o of extra) {
    try {
      out.add(new URL(o).origin);
    } catch {
      throw new Error(`"${o}" isn't an origin (like https://zataku.example.com)`);
    }
  }
  return [...out];
}

/** the host name in an origin; none for one without (a desktop app's own scheme is "null") */
function hostName(origin: string): string[] {
  try {
    return [new URL(origin).hostname];
  } catch {
    return [];
  }
}

/** reachable from other machines */
export function isExposed(host: string) {
  return !LOOPBACK.has(host);
}

function escapeAttr(s: string) {
  return s.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`);
}
