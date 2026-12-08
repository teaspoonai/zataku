import type { Plugin } from "../core/shell";

// Desk notes: the agent hears what the user does with the panels (opens, closes, moves or expands
// one) as a note for its next turn, so it knows what is in front of them without asking. What the
// agent did itself, through the command bridge, isn't told back to it. Changes close together are
// told together, as they ended up: a panel dragged across the desk and dropped is one move.

export interface DeskNotesOptions {
  /** how long the desk is left to settle before the agent is told, ms (default 1500) */
  delay?: number;
}

interface Seen {
  title: string;
  place: string;
  expanded: boolean;
}

export function deskNotes(opts: DeskNotesOptions = {}): Plugin {
  return {
    id: "desk-notes",
    setup(shell) {
      const delay = opts.delay ?? 1500;
      let tracking = false,
        agentRuns = 0;
      let timer: ReturnType<typeof setTimeout> | null = null;
      /** the desk as last seen */
      let last = new Map<string, Seen>();
      /** each panel the user changed since the agent was last told, as it was before */
      const before = new Map<string, Seen | null>();

      const read = () =>
        new Map(
          shell.panels
            .layout()
            .panels.map((p) => [
              p.panel,
              { title: p.title, place: p.place, expanded: !!p.expanded },
            ]),
        );
      const seen = () => {
        if (!tracking) return;
        const now = read();
        let moved = false;
        for (const key of new Set([...last.keys(), ...now.keys()])) {
          const was = last.get(key) ?? null,
            is = now.get(key) ?? null;
          if (same(was, is)) continue;
          moved = true;
          if (agentRuns > 0) {
            // the agent's doing: the user's changes to it count from here
            if (before.has(key)) before.set(key, is);
          } else if (!before.has(key)) before.set(key, was);
        }
        last = now;
        // the desk settles: tell once it has been still a moment (a click on a tab is no change)
        if (moved && before.size && !agentRuns) {
          if (timer) clearTimeout(timer);
          timer = setTimeout(tell, delay);
        }
      };
      const tell = () => {
        timer = null;
        const lines: string[] = [];
        for (const [key, was] of before) {
          const is = last.get(key) ?? null;
          if (!same(was, is)) lines.push(describe(was, is));
        }
        before.clear();
        const agent = shell.agents.active;
        if (lines.length && agent?.status === "connected" && agent.note)
          void agent.note(lines.join(" ")).catch(() => undefined);
      };

      const offs = [
        shell.panels.events.on("change", seen),
        shell.commands.events.on("run", ({ by }) => {
          if (by !== "agent") return;
          seen(); // what the user did before it is theirs
          agentRuns++;
        }),
        shell.commands.events.on("ran", ({ by }) => {
          if (by !== "agent") return;
          seen();
          agentRuns = Math.max(0, agentRuns - 1);
        }),
        // what the desk comes back as isn't news
        shell.events.on("ready", () => {
          last = read();
          tracking = true;
        }),
      ];
      return () => {
        if (timer) clearTimeout(timer);
        offs.forEach((off) => off());
      };
    },
  };
}

function same(a: Seen | null, b: Seen | null) {
  return a === b || (!!a && !!b && a.place === b.place && a.expanded === b.expanded);
}

const WHERE: Record<string, string> = {
  left: "docked on the left",
  right: "docked on the right",
  top: "docked at the top",
  bottom: "docked at the bottom",
  docked: "docked",
  float: "floating",
};

/** one change, as a sentence for the agent */
export function describe(was: Seen | null, is: Seen | null): string {
  if (!is) return `The user closed the ${was!.title} panel.`;
  const where = WHERE[is.place] ?? is.place;
  if (!was) return `The user opened the ${is.title} panel (${where}).`;
  if (is.expanded && !was.expanded)
    return `The user expanded the ${is.title} panel to fill the screen.`;
  if (was.expanded && !is.expanded)
    return `The user put the ${is.title} panel back from filling the screen (${where}).`;
  return `The user moved the ${is.title} panel (now ${where}).`;
}
