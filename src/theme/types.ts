/** the colours the shell is drawn with: each is one custom property on the root (see styles.css) */
export interface ThemeColors {
  /** behind everything, and inside fields */
  bg: string;
  /** panels */
  surface: string;
  /** what sits on a panel: buttons, the tab in front */
  surface2: string;
  border: string;
  text: string;
  /** quieter text */
  dim: string;
  /** the one colour that draws the eye: the main button, focus, links */
  accent: string;
  /** text on the accent */
  accentText: string;
  danger: string;
  warning: string;
  success: string;
  /** the user's own messages */
  user: string;
  /** a whole box-shadow, for what floats */
  shadow: string;
}

export interface Theme {
  id: string;
  name: string;
  scheme: "dark" | "light";
  colors: ThemeColors;
}

/** custom property for each colour */
export const COLOR_VARS: Record<keyof ThemeColors, string> = {
  bg: "--zt-bg",
  surface: "--zt-surface",
  surface2: "--zt-surface-2",
  border: "--zt-border",
  text: "--zt-text",
  dim: "--zt-dim",
  accent: "--zt-accent",
  accentText: "--zt-accent-text",
  danger: "--zt-danger",
  warning: "--zt-warning",
  success: "--zt-success",
  user: "--zt-user",
  shadow: "--zt-shadow",
};
