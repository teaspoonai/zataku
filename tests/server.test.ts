// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
