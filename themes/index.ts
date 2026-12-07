import dracula from "./dracula.json?raw";
import nord from "./nord.json?raw";
import solarizedLight from "./solarized-light.json?raw";
import { fromVSCode } from "../src/theme/vscode";
import type { Theme } from "../src/theme/types";

// A few themes to start with, each a VS Code colour theme file as you would find one (kept to the
// keys this shell reads). An app offers them with: for (const t of bundledThemes) shell.themes.add(t)

export const bundledThemes: Theme[] = [dracula, nord, solarizedLight].map((text) =>
  fromVSCode(text),
);
