import { Emitter } from "./emitter";

// Questions the app asks the user (not the agent's own, which are in its messages): may the
// agent see the screen, say. Something shows them (the chat, under its log) and answers them;
// with nothing to show them, a question is answered "no" at once.

export interface HostQuestion {
  id: string;
  text: string;
  options: { id: string; label: string; kind?: "allow" | "reject" }[];
}

export class Questions {
  readonly events = new Emitter<{ change: void }>();
  private pending: { q: HostQuestion; resolve: (option: string | null) => void }[] = [];
  private shown = 0;
  private serial = 0;

  /** what is waiting for an answer */
  list(): HostQuestion[] {
    return this.pending.map((p) => p.q);
  }

  /** ask; resolves with the option picked, or null when dismissed (or nothing can show it) */
  ask(q: Omit<HostQuestion, "id">): Promise<string | null> {
    if (!this.shown) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.pending.push({ q: { ...q, id: `q${++this.serial}` }, resolve });
      this.events.emit("change", undefined);
    });
  }

  answer(id: string, option: string | null) {
    const i = this.pending.findIndex((p) => p.q.id === id);
    if (i < 0) return;
    const [p] = this.pending.splice(i, 1);
    this.events.emit("change", undefined);
    p!.resolve(option);
  }

  /** something that shows the questions is there (until the returned function runs) */
  showing(): () => void {
    this.shown++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (--this.shown === 0) for (const p of this.pending.slice()) this.answer(p.q.id, null); // answering removes it
    };
  }
}
