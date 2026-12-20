import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { KEY_ALIASES, SHORTCUTS, type ShortcutRoute } from "../src/shortcutLegend.ts";

// The legend is documentation of the handlers. If someone adds or removes a key in a handler
// without touching the legend, one of these fails.
const HANDLER: Record<ShortcutRoute, string> = {
  challenge: "src/challengeControls.ts",
  compare: "src/compareControls.ts",
  agent: "src/routes/agentRoute.ts",
};
const ARROW: Record<string, string> = { "←": "arrowleft", "→": "arrowright", "↑": "arrowup", "↓": "arrowdown" };

describe("shortcut legend", () => {
  for (const route of Object.keys(SHORTCUTS) as ShortcutRoute[]) {
    const src = readFileSync(new URL(`../${HANDLER[route]}`, import.meta.url), "utf8");

    it(`${route}: every listed key is handled`, () => {
      for (const row of SHORTCUTS[route]) {
        for (const raw of row.keys) {
          const key = (KEY_ALIASES[raw] ?? raw).toLowerCase();
          if (key === "space") expect(src, `${route} Space`).toContain('k === " "');
          else if (ARROW[key]) expect(src, `${route} ${key}`).toContain(`"${ARROW[key]}"`);
          else if (/^[1-5]$/.test(key)) expect(src, `${route} 1-5`).toContain("[1-5]");
          else expect(src, `${route} ${raw}`).toContain(`k === "${key}"`);
        }
      }
    });

    it(`${route}: no key is listed twice, every row says what it does`, () => {
      const all = SHORTCUTS[route].flatMap((r) => r.keys);
      expect(new Set(all).size).toBe(all.length);
      for (const row of SHORTCUTS[route]) expect(row.action.length).toBeGreaterThan(3);
    });
  }
});
