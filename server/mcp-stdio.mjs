#!/usr/bin/env node
// The command bridge's MCP server as a stdio one, for an ACP agent that takes MCP servers only as
// commands to run (every ACP agent must; not all of them take one over HTTP). Each JSON-RPC message
// on stdin is posted to the bridge's streamable HTTP endpoint, and what comes back (JSON, or
// server-sent events) is written to stdout, one message per line.
//
//   node server/mcp-stdio.mjs http://localhost:5273/zataku/mcp?page=<id>
//
// Plain JavaScript with no packages, so it runs as it is, from the dev server or a deployment.

const url = process.argv[2];
if (!url || !/^https?:\/\//.test(url)) {
  process.stderr.write("usage: mcp-stdio.mjs <the bridge's MCP URL>\n");
  process.exit(2);
}

let protocolVersion = "";
let pending = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  pending += chunk;
  let nl;
  while ((nl = pending.indexOf("\n")) >= 0) {
    const line = pending.slice(0, nl).trim();
    pending = pending.slice(nl + 1);
    if (line) void forward(line);
  }
});
process.stdin.on("end", () => process.exit(0));

/** one message to the bridge, and its answer back */
async function forward(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const fail = (message) => {
    if (msg.id !== undefined && msg.method)
      write({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message } });
  };
  try {
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (protocolVersion) headers["mcp-protocol-version"] = protocolVersion;
    const res = await fetch(url, { method: "POST", headers, body: line });
    const text = await res.text();
    if (res.status === 202 || res.status === 204) return; // a notification, taken
    if (!res.ok) return fail(`the app's MCP server answered ${res.status}: ${text.slice(0, 200)}`);
    if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
      for (const event of text.split(/\r?\n\r?\n/)) {
        const data = event
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).replace(/^ /, ""))
          .join("\n");
        if (data) send(data);
      }
    } else if (text.trim()) send(text);
  } catch (e) {
    fail(`the app's MCP server can't be reached: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function send(json) {
  let m;
  try {
    m = JSON.parse(json);
  } catch {
    return;
  }
  // later requests say which version was agreed, as the HTTP transport asks
  if (m?.result?.protocolVersion && typeof m.result.protocolVersion === "string")
    protocolVersion = m.result.protocolVersion;
  write(m);
}

function write(m) {
  process.stdout.write(`${JSON.stringify(m)}\n`);
}
