import { Emitter, type Unsubscribe } from "../core/emitter";
import type { Store } from "../core/store";
import type { AgentConnection } from "./types";

// The agents the app can talk to, and the one it is talking to. Plugins register connections;
// the first one registered becomes active unless another was chosen before.

export interface HubEvents extends Record<string, unknown> {
  /** an agent was added or removed, or another became active */
  change: void;
  /** anything about the active agent changed (its messages, status, voice, sessions) */
  update: void;
}

export class AgentHub {
  readonly events = new Emitter<HubEvents>();
  private agents = new Map<string, AgentConnection>();
  private activeId: string | null = null;
  private unwatch: Unsubscribe[] = [];
  /** An MCP server (streamable HTTP) that offers the app's commands to an agent, for agents that
   *  take servers from the app when they start (ACP). agentCommands() sets it: its address names
   *  this page, so the agent acts on the page that is talking to it. */
  toolServer: { name: string; url: string } | null = null;

  constructor(private store: Store) {}

  list(): AgentConnection[] {
    return [...this.agents.values()];
  }
  get(id: string) {
    return this.agents.get(id);
  }
  get active(): AgentConnection | null {
    return this.activeId ? (this.agents.get(this.activeId) ?? null) : null;
  }

  register(agent: AgentConnection): Unsubscribe {
    if (this.agents.has(agent.id)) throw new Error(`agent "${agent.id}" is already registered`);
    this.agents.set(agent.id, agent);
    const wanted = this.store.get<string | null>("active", null);
    if (!this.activeId || wanted === agent.id) this.activate(agent.id, false);
    else this.events.emit("change", undefined);
    return () => {
      this.agents.delete(agent.id);
      if (this.activeId === agent.id) {
        agent.disconnect();
        this.activeId = null;
        this.watch(null);
        const next = this.list()[0];
        if (next) this.activate(next.id, false);
      }
      this.events.emit("change", undefined);
    };
  }

  /** talk to this one: it connects, the one before it disconnects */
  activate(id: string, remember = true) {
    const next = this.agents.get(id);
    if (!next) throw new Error(`no agent "${id}"`);
    if (remember) this.store.set("active", id);
    if (this.activeId !== id) {
      this.active?.voice?.stop();
      this.active?.disconnect();
      this.activeId = id;
      this.watch(next);
      next.connect();
    }
    this.events.emit("change", undefined);
    this.events.emit("update", undefined);
  }

  private watch(agent: AgentConnection | null) {
    for (const off of this.unwatch.splice(0)) off();
    if (!agent) return;
    const update = () => this.events.emit("update", undefined);
    for (const e of ["messages", "status", "voice", "sessions"] as const)
      this.unwatch.push(agent.on(e, update));
  }
}
