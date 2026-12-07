# Spike: Dockview as the desk

Question: can [Dockview](https://dockview.dev) (`dockview` 8.11, MIT, no dependencies) replace the
hand-written panel windows and give docking, tabs, edge regions and saved layouts?

Run: dev server up, then `node spike/run.mjs` (headless Chrome). The page is `spike/dockview.html`.

## Findings (2026-12-06)

| Question                                       | Answer                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which package for a no-framework app?          | `dockview`. `dockview-core` is internal; `dockview` re-exports it and adds nothing else.                                                                                                                                                                                                                                   |
| Does an iframe survive being moved?            | Yes with `renderer: "always"`: same document after a tab switch, a move to another group, a split, floating, re-docking, a move into an edge group, and an edge group collapsing. With the default `onlyWhenVisible` every one of those reloads it.                                                                        |
| Does it survive restoring a layout from JSON?  | No: `fromJSON` rebuilds the panels, so frames reload. Switching named layouts would restart apps unless panels are moved one by one instead.                                                                                                                                                                               |
| Can the backdrop show through and take clicks? | Not as shipped (opaque background, a watermark over an empty grid). Yes with a few CSS overrides, two ways: (A) nothing in the grid, panels only in edge groups; (B) a headerless, locked, see-through "stage" panel in the grid.                                                                                          |
| Is the free area known?                        | Yes. With (B) it is simply the stage panel's rectangle, and it follows every resize.                                                                                                                                                                                                                                       |
| Edge regions?                                  | `addEdgeGroup(...)` exists and is collapsible. **Corrected during the integration:** creating one by dropping a panel on an edge (`dockToEdgeGroups`) needs the paid `dockview-enterprise` package, and edge groups draw as a side bar with turned tabs. The integration uses ordinary groups split off the stage instead. |
| Saved layouts?                                 | `toJSON()` / `fromJSON()`, including edge groups (788 characters for the test layout).                                                                                                                                                                                                                                     |
| Size                                           | 414 kB minified without styles, 97 kB gzipped.                                                                                                                                                                                                                                                                             |

Not tested here: dragging with a real pointer (only the API moves), touch, keyboard navigation,
pop-out browser windows, theming to Zataku's look, and a full MCP App (the frame here is a
same-origin document; an app is a cross-origin proxy frame, moved by the same DOM mechanism).

## Recommendation

Adopt it, with approach (B): the stage is a panel. (Done: see `src/panels/manager.ts`.) Zataku keeps its panel types, dock launchers
and commands; `Panel` becomes a thin wrapper over a Dockview panel, always with `renderer: "always"`.
