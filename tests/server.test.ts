// @vitest-environment node
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { knownHost } from "../server/host";
import { pageOrigins, startServer, type RunningServer } from "../server/server";

// The standalone server, on ports of its own, serving a stand-in build.

let running: RunningServer, base: string, sandbox: number;

beforeAll(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zataku-dist-"));
  fs.mkdirSync(path.join(dir, "assets"));
  fs.writeFileSync(
    path.join(dir, "index.html"),
    "<!doctype html><html><head><title>t</title></head><body></body></html>",
  );
  fs.writeFileSync(path.join(dir, "assets", "app-abc123.js"), "console.log(1)");
  fs.writeFileSync(path.join(dir, "robots.txt"), "ok");
  const port = 41000 + Math.floor(Math.random() * 2000);
  sandbox = port + 1;
  running = await startServer({
    port,
    dir,
    bridge: true,
    acp: { agents: { mock: { command: process.execPath, args: ["tests/mock-acp-agent.mjs"] } } },
  });
  base = `http://127.0.0.1:${port}`;
});
afterAll(() => running.close());

/** a request as written, unlike fetch, which tidies the address; what came back */
const raw = (request: string, port = Number(new URL(base).port)) =>
  new Promise<string>((resolve, reject) => {
    let got = "";
    const socket = net.connect(port, "127.0.0.1", () => socket.write(request));
    socket.on("data", (d) => (got += d));
    socket.on("close", () => resolve(got));
    socket.on("error", reject);
  });

describe("the standalone server", () => {
  it("serves the page, telling it where the sandbox is", async () => {
    const r = await fetch(`${base}/`);
    expect(r.headers.get("cache-control")).toBe("no-cache");
    expect(await r.text()).toContain(`<meta name="zataku-sandbox" content="${sandbox}" />`);
  });

  it("serves the built files, the hashed ones for good", async () => {
    const js = await fetch(`${base}/assets/app-abc123.js`);
    expect(js.headers.get("content-type")).toMatch(/javascript/);
    expect(js.headers.get("cache-control")).toMatch(/immutable/);
    expect(await js.text()).toBe("console.log(1)");
    expect((await fetch(`${base}/robots.txt`)).headers.get("cache-control")).toBe("no-cache");
  });

  it("gives the page for its own routes, and 404 for a missing file", async () => {
    expect(await (await fetch(`${base}/some/route`)).text()).toContain("zataku-sandbox");
    expect((await fetch(`${base}/nope.js`)).status).toBe(404);
  });

  it("serves nothing outside the build", async () => {
    for (const p of [
      "/%2e%2e/package.json",
      "/..%2fpackage.json",
      "/assets/..%2f..%2fpackage.json",
    ])
      expect((await fetch(`${base}${p}`)).status).toBe(404);
  });

  it("mounts the server side: the ACP relay, the command bridge, the sandbox", async () => {
    expect((await (await fetch(`${base}/zataku/acp`)).json())[0]).toMatchObject({ id: "mock" });
    const mcp = await fetch(`${base}/zataku/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "t", version: "1" },
        },
      }),
    });
    expect(mcp.status).toBe(200);
    expect(await mcp.text()).toContain("zataku-app");
    const page = await fetch(`http://127.0.0.1:${sandbox}/sandbox`);
    expect(page.headers.get("content-security-policy")).toContain(
      `frame-ancestors ${base.replace("127.0.0.1", "localhost")}`,
    );
  });

  // any web page can send these to a server on this machine; an address that doesn't parse must
  // not end the process
  it("outlives malformed addresses", async () => {
    const upgrade = "Connection: Upgrade\r\nUpgrade: websocket\r\n";
    const answers = [];
    for (const [path, headers] of [
      ["/zataku/acp/%zz", upgrade],
      ["//", upgrade],
      ["/zataku/acp//", "Connection: close\r\n"],
      ["/zataku/bridge//", "Connection: close\r\n"],
    ] as const)
      answers.push(await raw(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n${headers}\r\n`));
    expect(answers.map((a) => a.split(" ")[1])).toEqual(["404", undefined, "404", "400"]);
    expect(
      await raw("GET // HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n", sandbox),
    ).toContain(" 404 ");
    // a source that can't be in a header is left out of the policy
    const csp = encodeURIComponent('{"resourceDomains":["\u4e2d","https://cdn.example"]}');
    const page = await fetch(`http://127.0.0.1:${sandbox}/sandbox?csp=${csp}`);
    expect(page.headers.get("content-security-policy")).toContain(
      "data: blob: https://cdn.example;",
    );
    expect((await fetch(`${base}/`)).status).toBe(200);
  });

  it("outlives connections that break", async () => {
    const port = Number(new URL(base).port);
    const upgrade = (host: string) =>
      `GET /zataku/acp/mock HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`;
    const broken = (host: string, then: (s: net.Socket) => void) =>
      new Promise<void>((resolve) => {
        const s = net.connect(port, "127.0.0.1", () => s.write(upgrade(host)));
        s.once("data", () => then(s));
        s.on("error", () => undefined);
        s.on("close", () => resolve());
      });
    // refused, and reset by the other side; then accepted, and sent what isn't a frame
    for (let i = 0; i < 30; i++) await broken("evil.example", (s) => s.resetAndDestroy());
    await broken("localhost", (s) => s.write(Buffer.from([0xff, 0xff, 0xff])));
    expect((await fetch(`${base}/`)).status).toBe(200);
  });

  it("starts for a page with a scheme of its own (a desktop app)", async () => {
    const at = 43500 + Math.floor(Math.random() * 1000);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zataku-dist-"));
    fs.writeFileSync(path.join(dir, "index.html"), "<head></head>");
    const app = await startServer({ port: at, dir, origins: ["app://zataku"] });
    expect((await fetch(`http://127.0.0.1:${at}/`)).status).toBe(200);
    await app.close();
  });

  it("doesn't start an agent, or run commands, for a name that isn't its own", async () => {
    const host = (name: string) => `Host: ${name}\r\nOrigin: http://${name}\r\n`;
    const ws =
      "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n";
    const evil = host("evil.example:5273");
    expect(await raw(`GET /zataku/acp/mock HTTP/1.1\r\n${evil}${ws}\r\n`)).toContain(" 403 ");
    expect(await raw(`GET /zataku/mcp HTTP/1.1\r\n${evil}Connection: close\r\n\r\n`)).toContain(
      " 403 ",
    );
    const names = ["app.example.com", ".example.org"];
    for (const ok of [
      "localhost:1",
      "127.0.0.1:1",
      "[::1]:1",
      "192.168.1.5",
      "app.example.com",
      "a.example.org",
    ])
      expect(knownHost(ok, names), ok).toBe(true);
    for (const no of [
      "evil.example:1",
      "localhost.evil.example",
      "evilexample.org",
      "127.0.0.1.evil.example",
    ])
      expect(knownHost(no, names), no).toBe(false);
  });

  it("refuses other methods on the app's files", async () => {
    expect((await fetch(`${base}/`, { method: "POST" })).status).toBe(405);
  });
});

describe("the page's origins", () => {
  it("are this machine's names for it, its address, and any given", () => {
    expect(pageOrigins(8080, "127.0.0.1", [])).toEqual([
      "http://localhost:8080",
      "http://127.0.0.1:8080",
    ]);
    expect(pageOrigins(8080, "192.168.1.5", ["https://z.example.com/app"])).toEqual([
      "http://localhost:8080",
      "http://127.0.0.1:8080",
      "http://192.168.1.5:8080",
      "https://z.example.com",
    ]);
    expect(() => pageOrigins(8080, "127.0.0.1", ["nope"])).toThrow(/isn't an origin/);
  });
});
