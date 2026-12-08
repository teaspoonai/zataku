import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { isExposed, startServer, type ServerConfig } from "./server";

// zataku's standalone server, from the command line (npm start, after npm run build):
//
//   node dist-server/cli.js [--config zataku.config.json] [--port 5273] [--host 127.0.0.1]
//                           [--sandbox-port 5274] [--origin https://app.example.com] [--dir dist]
//
// The config file is JSON: the same settings as these flags, and what the server side runs
// (bridge, demo, acp.agents). PORT and HOST in the environment work too; flags win over both.

const HELP = `zataku: the built app and its server side, on one port.

  --config <file>       settings (default: zataku.config.json, if there is one)
  --port <n>            the page's port (default 5273)
  --host <address>      the interface to listen on (default 127.0.0.1; 0.0.0.0 for the network)
  --sandbox-port <n>    the app sandbox's port (default: port + 1)
  --sandbox-origin <o>  where the browser reaches the sandbox, behind a proxy
  --origin <o>          another address the page is reached at (more than once is fine)
  --dir <folder>        the built app (default: dist)
`;

async function main() {
  const { values } = parseArgs({
    options: {
      config: { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
      "sandbox-port": { type: "string" },
      "sandbox-origin": { type: "string" },
      origin: { type: "string", multiple: true },
      dir: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    process.stdout.write(HELP);
    return;
  }
  const file = values.config ?? (fs.existsSync("zataku.config.json") ? "zataku.config.json" : "");
  let config: ServerConfig = {};
  if (file) {
    try {
      config = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      throw new Error(`${file} couldn't be read: ${e instanceof Error ? e.message : String(e)}`, {
        cause: e,
      });
    }
    // a relative folder in it is from the file's own folder
    if (config.dir) config.dir = path.resolve(path.dirname(file), config.dir);
  }
  const port = num(values.port, "port") ?? num(process.env.PORT, "port");
  const sandboxPort = num(values["sandbox-port"], "sandbox-port");
  const host = values.host ?? process.env.HOST;
  config = {
    ...config,
    ...(port ? { port } : {}),
    ...(host ? { host } : {}),
    ...(sandboxPort ? { sandboxPort } : {}),
    ...(values["sandbox-origin"] ? { sandboxOrigin: values["sandbox-origin"] } : {}),
    ...(values.origin ? { origins: [...(config.origins ?? []), ...values.origin] } : {}),
    ...(values.dir ? { dir: values.dir } : {}),
  };

  const running = await startServer(config);
  const agents = Object.keys(config.acp?.agents ?? {});
  console.log(`zataku: ${running.url}`);
  console.log(
    `  sandbox on port ${config.sandboxPort ?? (config.port ?? 5273) + 1}` +
      `${config.bridge ? ", command bridge at /zataku/mcp" : ""}` +
      `${agents.length ? `, ACP agents: ${agents.join(", ")}` : ""}` +
      `${config.demo ? ", demo MCP server at /demo/mcp" : ""}`,
  );
  if (isExposed(config.host ?? "127.0.0.1"))
    console.warn(
      "  reachable from the network: whoever reaches it can run the app's commands and start its agents",
    );
  const stop = () => {
    void running.close().then(() => process.exit(0));
    setTimeout(() => process.exit(0), 4000).unref();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

/** a port number from a flag or the environment */
function num(v: string | undefined, name: string) {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0 || n > 65535) throw new Error(`--${name} is a port number`);
  return n;
}

main().catch((e) => {
  console.error(`zataku: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
