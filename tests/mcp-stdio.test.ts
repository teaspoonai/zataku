// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { startServer, type RunningServer } from "../server/server";
import { MCP_STDIO } from "../server/acp";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The command bridge as a stdio MCP server (server/mcp-stdio.mjs), as an agent that takes MCP
// servers only as commands runs it: an MCP client over its stdin and stdout, against a server.

let running: RunningServer, url: string;
beforeAll(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zataku-dist-"));
  fs.writeFileSync(path.join(dir, "index.html"), "<html><head></head></html>");
  const port = 43000 + Math.floor(Math.random() * 2000);
  running = await startServer({ port, dir, bridge: true });
  url = `http://127.0.0.1:${port}/zataku/mcp`;
});
afterAll(() => running.close());

describe("the bridge on stdio", () => {
  it("is found where the relay runs", () => {
    expect(MCP_STDIO?.args[0]).toMatch(/server\/mcp-stdio\.mjs$/);
  });

  it("serves the bridge's tools to an MCP client on its stdin and stdout", async () => {
    const client = new Client({ name: "t", version: "1" });
    await client.connect(
      new StdioClientTransport({ command: MCP_STDIO!.command, args: [...MCP_STDIO!.args, url] }),
    );
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["list_commands", "run_command"]);
    const r = await client.callTool({ name: "list_commands", arguments: {} });
    expect(JSON.stringify(r.content)).toContain("isn't open anywhere"); // no page: said so
    await client.close();
  });
});
