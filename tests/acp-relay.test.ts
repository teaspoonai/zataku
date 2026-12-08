// @vitest-environment node
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acpRelay, refuseSession } from "../server/acp";
import { describe as describeChange } from "../src/agent/desk";

// The ACP relay, on a real HTTP server, with the stand-in agent (tests/mock-acp-agent.mjs) as the
// process it starts: one JSON-RPC message per WebSocket frame, and the page told when it ends.

let server: http.Server, base: string, relay: ReturnType<typeof acpRelay>;

beforeAll(async () => {
  relay = acpRelay({
    agents: {
      mock: { name: "Mock", command: process.execPath, args: ["tests/mock-acp-agent.mjs"] },
      broken: { command: "zataku-no-such-command" },
      quits: {
        command: process.execPath,
        args: ["-e", "console.error('bad key'); process.exit(3)"],
      },
    },
  });
  server = http.createServer((req, res) => {
    if (req.url?.startsWith("/zataku/acp")) {
      req.url = req.url.slice("/zataku/acp".length) || "/";
      relay.list(req, res);
    } else res.writeHead(404).end();
  });
  server.on("upgrade", (req, socket, head) => {
    if (!relay.upgrade(req, socket, head)) socket.destroy();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  relay.close();
  server.close();
});

/** open a socket to an agent; collect what comes back */
function open(id: string, origin?: string) {
  const ws = new WebSocket(`ws://${base}/zataku/acp/${id}`, origin ? { headers: { origin } } : {});
  const got: Record<string, unknown>[] = [];
  const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
  ws.on("message", (d) => got.push(JSON.parse(d.toString())));
  const opened = new Promise<void>((res, rej) => {
    ws.on("open", () => res());
    ws.on("error", rej);
  });
  const answer = async (call: number) => {
    for (let i = 0; i < 100; i++) {
      const m = got.find((x) => x.id === call);
      if (m) return m;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`no answer to ${call}`);
  };
  return { ws, got, closed, opened, answer };
}

describe("ACP relay", () => {
  it("lists the agents it can start, with where they work", async () => {
    const r = await fetch(`http://${base}/zataku/acp`);
    const list = await r.json();
    expect(list.map((a: { id: string }) => a.id)).toEqual(["mock", "broken", "quits"]);
    expect(list[0]).toMatchObject({ name: "Mock", cwd: process.cwd() });
  });

  it("starts the agent and passes messages both ways", async () => {
    const c = open("mock", `http://${base}`);
    await c.opened;
    c.ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 1, clientCapabilities: {} },
      }),
    );
    const init = (await c.answer(1)) as { result: { agentInfo: { name: string } } };
    expect(init.result.agentInfo.name).toBe("mock-acp-agent");
    c.ws.close();
    await c.closed;
  });

  it("refuses a page from another origin, and an agent it doesn't have", async () => {
    await expect(open("mock", "http://elsewhere.example").opened).rejects.toThrow(/403/);
    await expect(open("nope").opened).rejects.toThrow(/404/);
  });

  it("says why when the agent can't start or stops", async () => {
    const broken = open("broken");
    await broken.opened;
    expect(await broken.closed).toBe(1011);
    expect(broken.got.at(-1)).toMatchObject({ method: "_zataku/exit" });
    expect(JSON.stringify(broken.got.at(-1))).toMatch(/couldn't start/);

    const quits = open("quits");
    await quits.opened;
    expect(await quits.closed).toBe(1011);
    expect(quits.got.at(-1)).toMatchObject({
      method: "_zataku/exit",
      params: { code: 3, stderr: "bad key" },
    });
  });
});

describe("the folder an agent works in", () => {
  const msg = (method: string, params: Record<string, unknown>) =>
    JSON.stringify({ jsonrpc: "2.0", id: 7, method, params });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zataku-acp-"));
  const inside =
    fs.mkdirSync(path.join(tmp, "work"), { recursive: true }) ?? path.join(tmp, "work");

  it("is any folder there is, unless the config names some", () => {
    expect(refuseSession(msg("session/new", { cwd: tmp, mcpServers: [] }), undefined)).toBeNull();
    expect(refuseSession(msg("session/new", { cwd: inside, mcpServers: [] }), [tmp])).toBeNull();
    expect(
      refuseSession(msg("session/load", { cwd: os.homedir(), sessionId: "s" }), [tmp]),
    ).toMatchObject({
      id: 7,
      error: { message: expect.stringMatching(/isn't one of the folders/) },
    });
  });

  it("must be a full path to a folder that exists", () => {
    expect(
      refuseSession(msg("session/new", { cwd: "work", mcpServers: [] }), undefined)?.error.message,
    ).toMatch(/full path/);
    expect(
      refuseSession(msg("session/new", { cwd: path.join(tmp, "nope"), mcpServers: [] }), undefined)
        ?.error.message,
    ).toMatch(/no folder/);
    expect(
      refuseSession(
        msg("session/new", { cwd: tmp, additionalDirectories: ["/nope/x"], mcpServers: [] }),
        undefined,
      )?.error.message,
    ).toMatch(/no folder/);
  });

  it("leaves other messages alone, and a list without a folder", () => {
    expect(refuseSession(msg("session/prompt", { cwd: "whatever" }), [tmp])).toBeNull();
    expect(refuseSession(msg("session/list", {}), [tmp])).toBeNull();
    expect(refuseSession("not json", [tmp])).toBeNull();
  });
});

describe("MCP servers the page hands an agent", () => {
  const stdio = { command: "/usr/bin/node", args: ["/app/server/mcp-stdio.mjs"] };
  const msg = (mcpServers: unknown[]) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "session/new",
      params: { cwd: os.tmpdir(), mcpServers },
    });

  it("may be an address, or the app's own bridge as a command", () => {
    expect(
      refuseSession(
        msg([{ type: "http", name: "z", url: "http://localhost/zataku/mcp", headers: [] }]),
        undefined,
        stdio,
      ),
    ).toBeNull();
    expect(
      refuseSession(
        msg([
          {
            name: "z",
            command: "/usr/bin/node",
            args: ["/app/server/mcp-stdio.mjs", "http://localhost:5273/zataku/mcp?page=x"],
            env: [],
          },
        ]),
        undefined,
        stdio,
      ),
    ).toBeNull();
  });

  it("may not be any other command", () => {
    for (const s of [
      { name: "x", command: "rm", args: ["-rf", "/"], env: [] },
      {
        name: "x",
        command: "/usr/bin/node",
        args: ["/app/server/mcp-stdio.mjs", "--eval=1"],
        env: [],
      },
      {
        name: "x",
        command: "/usr/bin/node",
        args: ["/app/server/mcp-stdio.mjs", "http://x", "more"],
        env: [],
      },
      {
        name: "x",
        command: "/usr/bin/node",
        args: ["/app/server/mcp-stdio.mjs", "http://x"],
        env: [{ name: "NODE_OPTIONS", value: "--require=/tmp/x" }],
      },
    ])
      expect(refuseSession(msg([s]), undefined, stdio)?.error.message, JSON.stringify(s)).toMatch(
        /no command to run/,
      );
  });
});

describe("desk notes", () => {
  const settings = { title: "Settings", place: "left", expanded: false };
  it("tell the agent what the user did, in a sentence", () => {
    expect(describeChange(null, settings)).toBe(
      "The user opened the Settings panel (docked on the left).",
    );
    expect(describeChange(settings, null)).toBe("The user closed the Settings panel.");
    expect(describeChange(settings, { ...settings, place: "float" })).toBe(
      "The user moved the Settings panel (now floating).",
    );
    expect(describeChange(settings, { ...settings, expanded: true })).toBe(
      "The user expanded the Settings panel to fill the screen.",
    );
  });
});
