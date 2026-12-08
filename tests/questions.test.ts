import { describe, expect, it } from "vitest";
import { Questions } from "../src/core/questions";

describe("the app's questions", () => {
  const q = { text: "May it?", options: [{ id: "yes", label: "Yes" }] };

  it("are answered no at once when nothing can show them", async () => {
    expect(await new Questions().ask(q)).toBeNull();
  });

  it("wait for the answer while something shows them", async () => {
    const qs = new Questions();
    qs.showing();
    const answer = qs.ask(q);
    expect(qs.list()).toHaveLength(1);
    qs.answer(qs.list()[0]!.id, "yes");
    expect(await answer).toBe("yes");
    expect(qs.list()).toHaveLength(0);
  });

  it("are dismissed when nothing shows them any more", async () => {
    const qs = new Questions();
    const stop = qs.showing();
    const answer = qs.ask(q);
    stop();
    expect(await answer).toBeNull();
  });
});
