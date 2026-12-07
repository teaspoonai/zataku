import { createDockview, themeDark, type DockviewApi } from "dockview";
import "dockview/dist/styles/dockview.css";

// Spike: can Dockview be Zataku's desk? See spike/README.md for the questions and what was found.

const frame = () => {
  const f = document.createElement("iframe");
  // each load of the document gets a new id: a reload shows as a changed id
  f.srcdoc =
    `<body style="font:14px system-ui"><b id="id"></b><script>document.getElementById("id").textContent = Math.random().toString(36).slice(2, 8)</` +
    `script></body>`;
  return f;
};

const params = new URLSearchParams(location.search);
const api: DockviewApi = createDockview(document.getElementById("dock")!, {
  theme: themeDark,
  defaultRenderer: (params.get("renderer") as "always" | "onlyWhenVisible") ?? "always",
  dockToEdgeGroups: true,
  floatingGroupBounds: "boundedWithinViewport",
  createComponent: ({ name }) => {
    const element = document.createElement("div");
    element.style.height = "100%";
    return {
      element,
      init() {
        if (name === "frame") element.append(frame());
        else if (name === "stage") element.dataset.stage = "1";
        else element.textContent = name;
      },
    };
  },
});
Object.assign(window, { api, clicks: 0 });
document.getElementById("behind")!.onclick = () => {
  (window as any).clicks++;
};
