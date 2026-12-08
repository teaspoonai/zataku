import type { Plugin } from "../core/shell";
import { describe } from "../core/commands";
import { errorText } from "../core/dom";

// The page's end of the command bridge (server/bridge.ts): it tells the bridge which commands the
// agent may run (the ones marked `agent`, as they are on offer now), and runs the ones the agent
// asks for. Nothing else is reachable: a command not marked for the agent is refused here, whatever
// the bridge sends.

export interface AgentCommandsOptions {
  /** where the bridge is mounted (default "/zataku/bridge") */
  url?: string;
  /** where its MCP endpoint is (default "/zataku/mcp") */
  mcp?: string;
}

export function agentCommands(opts: AgentCommandsOptions = {}): Plugin {
  const base = (opts.url ?? "/zataku/bridge").replace(/\/$/, "");
  return {
    id: "agent-commands",
    setup(shell) {
      // the page names itself, so the address an agent was given outlives a reconnect
      const page = randomId();
      let ready = false,
        sent = "";
      const offered = () => shell.commands.list().filter((c) => c.agent);
      const publish = () => {
        if (!ready) return;
        const list = offered().map((c) => ({
          id: c.id,
          title: c.title,
          description: describe(c),
          ...(c.input ? { input: c.input } : {}),
        }));
        const json = JSON.stringify(list);
        if (json === sent) return;
        sent = json;
        void fetch(`${base}/commands?page=${encodeURIComponent(page)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: json,
        }).catch(() => {
          sent = "";
        });
      };
      const events = new EventSource(`${base}/events?page=${page}`);
      shell.agents.toolServer = {
        name: "zataku",
        url: new URL(`${opts.mcp ?? "/zataku/mcp"}?page=${page}`, location.href).href,
      };
      events.onmessage = (e) => {
        let m: {
          type?: string;
          page?: string;
          call?: string;
          id?: string;
          args?: Record<string, unknown>;
        };
        try {
          m = JSON.parse(e.data);
        } catch {
          return;
        }
        if (m.type === "hello") {
          ready = true;
          sent = "";
          publish();
          return;
        } // also after a reconnect
        if (m.type !== "run" || !m.call || !m.id) return;
        const call = m.call,
          id = m.id;
        const answer = (outcome: unknown) =>
          void fetch(`${base}/result?call=${encodeURIComponent(call)}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(outcome),
          }).catch(() => undefined);
        if (!offered().some((c) => c.id === id)) {
          answer({ ok: false, error: `"${id}" isn't something the agent can run` });
          return;
        }
        shell.commands.run(id, m.args ?? {}, { by: "agent" }).then(
          (result) => answer({ ok: true, result: serializable(result) }),
          (err) => answer({ ok: false, error: errorText(err) }),
        );
      };
      // descriptions say what is open now, so what happens on the desk republishes them too
      const offs = [
        shell.commands.events.on("change", publish),
        shell.panels.events.on("change", publish),
      ];
      return () => {
        events.close();
        shell.agents.toolServer = null;
        offs.forEach((off) => off());
      };
    },
  };
}

/** a random name (crypto.randomUUID is only there in a secure context, and a page on the LAN isn't) */
function randomId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function serializable(v: unknown) {
  if (
    v === undefined ||
    v === null ||
    typeof v === "string" ||
    typeof v === "number" ||
    typeof v === "boolean"
  )
    return v ?? null;
  try {
    return JSON.parse(JSON.stringify(v));
  } catch {
    return null;
  }
}
