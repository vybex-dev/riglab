// The keyboard shortcuts of each tool route, in one place. The "?" overlay in the shell renders
// this, and tools/shell_check.mjs and src/shortcutLegend.test.ts check it against the handlers'
// documented keys. No DOM here, so Node can import it.

export type ShortcutRoute = "challenge" | "compare" | "agent";

export type ShortcutRow = {
  /** Each entry is one key cap, e.g. ["Space"] or ["←", "→"] (either key). */
  keys: string[];
  action: string;
};

export const SHORTCUTS: Record<ShortcutRoute, ShortcutRow[]> = {
  challenge: [
    { keys: ["Space"], action: "Run or pause" },
    { keys: ["R"], action: "Reset the robot" },
    { keys: ["S"], action: "Shove the robot" },
    { keys: ["←", "→"], action: "Turn left or right" },
    { keys: ["↑", "↓"], action: "Faster or slower" },
    { keys: ["+", "−"], action: "Zoom in or out" },
    { keys: ["1", "2", "3", "4", "5"], action: "Switch camera view" },
  ],
  compare: [
    { keys: ["Space"], action: "Run or pause both lanes" },
    { keys: ["R"], action: "Reset both lanes" },
    { keys: ["S"], action: "Shove both robots" },
    { keys: ["L"], action: "Link or unlink the two challenges" },
    { keys: ["+", "−"], action: "Zoom in or out" },
  ],
  agent: [
    { keys: ["Space"], action: "Start, pause or resume the agent" },
    { keys: ["+", "−"], action: "Zoom in or out" },
    { keys: ["1", "2", "3", "4", "5"], action: "Switch camera view" },
  ],
};

/** Shown under every legend, on every tool route. */
export const GLOBAL_SHORTCUTS: ShortcutRow[] = [
  { keys: ["?"], action: "Show or hide this list" },
  { keys: ["Esc"], action: "Close this list" },
];

/** Typed characters that are written differently on a key cap. */
export const KEY_ALIASES: Record<string, string> = { "−": "-" };
