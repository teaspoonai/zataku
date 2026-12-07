import { h } from "../core/dom";
import type { PanelManager } from "./manager";

// The dock: a launcher for every panel type that asks for one. A launcher shows its panel, or
// hides it when it is open.

export function mountDock(el: HTMLElement, panels: PanelManager) {
  const draw = () => {
    const buttons = panels
      .types_()
      .filter((t) => t.dock)
      .map((t) => {
        const open = !!panels.get(t.id);
        return h(
          "button.zt-dock-button",
          {
            type: "button",
            title: t.title,
            "aria-label": t.title,
            "aria-pressed": String(open),
            "data-panel": t.id,
            onclick: () => panels.toggle(t.id),
          },
          t.icon ?? t.title.slice(0, 1),
        );
      });
    el.replaceChildren(...buttons);
  };
  draw();
  return panels.events.on("change", draw);
}
