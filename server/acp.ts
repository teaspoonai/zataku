import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";

// The ACP relay: agents that speak the Agent Client Protocol (https://agentclientprotocol.com),
// started on this machine for the page. An ACP agent talks over its stdin and stdout, and a page
// can't start a process, so the page connects here, and the relay starts the agent and passes the
// messages through, one JSON-RPC message per WebSocket text frame either way:
//
//   page (the ACP client) ── WebSocket /zataku/acp/<id> ── relay ── stdio ── the agent's process
//   page -> GET /zataku/acp      the agents set up here: [{id, name, cwd}]
//
// One process per connection: it starts when the page connects and is stopped when the page goes.
// Only the agents in the config are ever started (the page names one; it never gives a command),
// and only for a page from this server's own origin, since any web page can open a WebSocket.
// Whoever can reach this server can still start them, as with the command bridge: keep it on a
// network you trust.
// When the process ends, the page is told why before the socket closes, in an ACP extension
// notification: {"method": "_zataku/exit", "params": {"code", "signal", "stderr"}}.
//
// The folder an agent works in is a session's (ACP's `cwd`), and the page may choose it: the user
// sets it in Settings. The relay looks at every session the page starts, loads or lists, and
// refuses a folder that isn't a directory here, or (with `folders` in the config) isn't inside one
// of those. The process itself runs in the config's `cwd`.

export interface AcpAgentConfig {
  /** what the agent picker shows (default: its id) */
  name?: string;
  command: string;
  args?: string[];
  /** added to this server's environment */
  env?: Record<string, string>;
  /** where it runs, and the folder its sessions work in unless the user picks another (default:
   *  this server's). "~" is the home folder. */
  cwd?: string;
  /** the folders the user may pick for it to work in, and their subfolders (default: any folder
   *  here). "~" is the home folder. */
  folders?: string[];
}

export interface AcpRelayOptions {
  agents: Record<string, AcpAgentConfig>;
}

export interface AcpAgentInfo {
  id: string;
  name: string;
  /** the folder it works in unless the user picks another */
  cwd: string;
  /** the folders the user may pick from (and below); absent: any */
  folders?: string[];
  /** the home folder on the server, for a "~" the user types */
  home: string;
  /** the command that serves the app's commands as a stdio MCP server, for an agent that takes
   *  MCP servers only as commands: run it with the bridge's URL after these args */
  mcpStdio?: { command: string; args: string[] };
}

/** the command bridge as a stdio MCP server (server/mcp-stdio.mjs), wherever this runs from */
export const MCP_STDIO = (() => {
  const here = (rel: string) => {
    try {
      return fileURLToPath(new URL(rel, import.meta.url));
    } catch {
      return "";
    }
  };
  const script = [
    here("./mcp-stdio.mjs"),
    here("../server/mcp-stdio.mjs"),
    path.resolve("server/mcp-stdio.mjs"),
  ].find((p) => p && fs.existsSync(p));
  return script ? { command: process.execPath, args: [script] } : null;
})();

/** the methods whose params name the folder a session works in */
const SESSION_METHODS = new Set(["session/new", "session/load", "session/resume", "session/list"]);

const STDERR_KEPT = 4000;
const STOP_GRACE_MS = 3000;
const ID = /^[A-Za-z0-9._-]{1,64}$/;

export function acpRelay(opts: AcpRelayOptions) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  const running = new Set<ChildProcess>();
  const agents = Object.entries(opts.agents).filter(([id]) => ID.test(id));
  const info = (): AcpAgentInfo[] =>
    agents.map(([id, a]) => ({
      id,
      name: a.name ?? id,
      cwd: folder(a.cwd ?? "."),
      home: os.homedir(),
      ...(MCP_STDIO ? { mcpStdio: MCP_STDIO } : {}),
      ...(a.folders ? { folders: a.folders.map(folder) } : {}),
    }));

  /** GET /zataku/acp: the agents set up here */
  const list = (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? "/").split("?")[0];
    if (req.method !== "GET" || (path !== "/" && path !== "")) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(info()));
  };

  /** an HTTP upgrade: true when it was for us (to /zataku/acp/<id>) */
  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): boolean => {
    // matched as it came: any page can send any address here, and parsing a malformed one (a stray
    // "%", "//") throws, which in an event listener would take the whole server down. An id needs
    // no decoding (ID).
    const m = /^\/zataku\/acp\/([^/?]+)(?:\?.*)?$/.exec(req.url ?? "/");
    if (!m) return false;
    const id = m[1]!;
    const config = agents.find(([k]) => k === id)?.[1];
    const origin = req.headers.origin;
    const sameOrigin = !origin || safeHost(origin) === req.headers.host;
    if (!config || !sameOrigin) {
      socket.end(`HTTP/1.1 ${config ? "403 Forbidden" : "404 Not Found"}\r\n\r\n`);
      return true;
    }
    wss.handleUpgrade(req, socket, head, (ws) => relay(ws, id, config));
    return true;
  };

  const relay = (ws: WebSocket, id: string, config: AcpAgentConfig) => {
    ws.on("error", () => undefined); // a broken frame, say: it closes, and that stops the agent
    let child: ChildProcess;
    let stderr = "";
    const tell = (params: Record<string, unknown>) => {
      if (ws.readyState === ws.OPEN)
        ws.send(JSON.stringify({ jsonrpc: "2.0", method: "_zataku/exit", params }));
    };
    try {
      child = spawn(config.command, config.args ?? [], {
        cwd: folder(config.cwd ?? "."),
        env: { ...process.env, ...config.env },
        stdio: ["pipe", "pipe", "pipe"],
        // its own process group, so stopping it stops what it started (npx, a CLI under it)
        detached: process.platform !== "win32",
        shell: process.platform === "win32",
      });
    } catch (e) {
      tell({ code: null, signal: null, stderr: `it couldn't start: ${String(e)}` });
      ws.close(1011, "the agent couldn't start");
      return;
    }
    running.add(child);
    let pending = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      pending += chunk;
      let nl: number;
      while ((nl = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, nl).trim();
        pending = pending.slice(nl + 1);
        if (line && ws.readyState === ws.OPEN) ws.send(line);
      }
    });
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_KEPT);
      if (process.env.ZATAKU_ACP_LOG) process.stderr.write(`[acp ${id}] ${chunk}`);
    });
    child.stdin!.on("error", () => undefined); // it went away mid-write: its exit says why
    child.on("error", (e) => {
      // could not be started at all (no such command)
      running.delete(child);
      tell({ code: null, signal: null, stderr: `it couldn't start: ${e.message}` });
      ws.close(1011, "the agent couldn't start");
    });
    child.on("exit", (code, signal) => {
      running.delete(child);
      if (code)
        console.warn(
          `[zataku] ACP agent "${id}" exited with ${code}: ${stderr.trim().slice(-500)}`,
        );
      tell({ code, signal, stderr: stderr.trim().slice(-1500) });
      ws.close(code ? 1011 : 1000, "the agent stopped");
    });
    const roots = config.folders?.map(folder);
    ws.on("message", (data, binary) => {
      if (binary || !child.stdin?.writable) return;
      const text = data.toString();
      const refused = refuseSession(text, roots);
      if (refused) {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(refused));
        return;
      }
      child.stdin.write(`${text}\n`);
    });
    ws.on("close", () => stop(child));
  };

  const stop = (child: ChildProcess) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    kill(child, "SIGTERM");
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) kill(child, "SIGKILL");
    }, STOP_GRACE_MS).unref();
  };

  /** stop every agent (the server is going) */
  const close = () => {
    for (const child of running) kill(child, "SIGTERM");
    running.clear();
    wss.close();
  };
  process.once("exit", close);

  return { list, upgrade, close, info };
}

function kill(child: ChildProcess, sig: NodeJS.Signals) {
  try {
    if (process.platform !== "win32" && child.pid) process.kill(-child.pid, sig);
    else child.kill(sig);
  } catch {
    // already gone
  }
}

/** a folder from the config: "~" is the home folder, and a relative one is from this server's */
function folder(p: string) {
  return path.resolve(p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p);
}

/** A message from the page that starts, loads or lists sessions in a folder it may not use, or
 *  hands the agent an MCP server to run that isn't the app's own: the error to answer it with, in
 *  place of passing it on. (An MCP server given as a command is one the agent starts: from the
 *  page, the only one allowed is the bridge's, below.) */
export function refuseSession(
  text: string,
  roots: string[] | undefined,
  stdio: { command: string; args: string[] } | null = MCP_STDIO,
) {
  let m: { id?: unknown; method?: unknown; params?: Record<string, unknown> };
  try {
    m = JSON.parse(text);
  } catch {
    return null;
  }
  if (!m || typeof m.method !== "string" || !SESSION_METHODS.has(m.method)) return null;
  const p = m.params ?? {};
  const asked = [
    ...(m.method === "session/list" && p.cwd == null ? [] : [p.cwd]),
    ...(Array.isArray(p.additionalDirectories) ? p.additionalDirectories : []),
  ];
  const refuse = (why: string) =>
    m.id === undefined ? null : { jsonrpc: "2.0", id: m.id, error: { code: -32602, message: why } };
  for (const dir of asked) {
    const why = folderProblem(dir, roots);
    if (why) return refuse(why);
  }
  for (const server of Array.isArray(p.mcpServers) ? p.mcpServers : []) {
    const s = server as { type?: unknown; command?: unknown; args?: unknown; env?: unknown };
    if (s.type === "http" || s.type === "sse") continue; // an address: the agent runs nothing
    const args = Array.isArray(s.args) ? s.args : [];
    const ours =
      !!stdio &&
      s.command === stdio.command &&
      args.length === stdio.args.length + 1 &&
      stdio.args.every((a, i) => args[i] === a) &&
      /^https?:\/\//.test(String(args.at(-1))) &&
      (!Array.isArray(s.env) || s.env.length === 0);
    if (!ours)
      return refuse("the page may hand an agent no command to run but the app's own MCP server");
  }
  return null;
}

function folderProblem(dir: unknown, roots: string[] | undefined): string | null {
  if (typeof dir !== "string" || !path.isAbsolute(dir))
    return `the folder to work in must be a full path (got ${JSON.stringify(dir)})`;
  let real: string;
  try {
    real = fs.realpathSync(dir);
    if (!fs.statSync(real).isDirectory()) return `${dir} isn't a folder`;
  } catch {
    return `there is no folder ${dir} on the server`;
  }
  if (!roots) return null;
  const inside = roots.some((root) => {
    let r: string;
    try {
      r = fs.realpathSync(root);
    } catch {
      return false;
    }
    const rel = path.relative(r, real);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
  return inside
    ? null
    : `${dir} isn't one of the folders this agent may work in (${roots.join(", ")})`;
}

function safeHost(origin: string) {
  try {
    return new URL(origin).host;
  } catch {
    return "";
  }
}
