// @vitest-environment jsdom
import axe from "axe-core";
import { afterEach, describe, expect, it } from "vitest";
import { renderShortcutDialog, renderToolBar, renderToolFooter, type Shell } from "../src/shell.ts";

const shell = { routeHref: (r: string) => `/#/${r}` } as unknown as Shell;

async function violations(html: string) {
  document.body.innerHTML = html;
  const r = await axe.run(document.body, {
    // jsdom has no layout or paint, so colour contrast cannot be judged here. The nightly
    // Lighthouse and axe runs in a real browser cover it.
    rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
  });
  return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(" | ")}`);
}

afterEach(() => (document.body.innerHTML = ""));

describe("shared shell markup passes axe", () => {
  for (const route of ["challenge", "compare", "agent"] as const) {
    it(`${route}: toolbar, footer and live region`, async () => {
      const html = `${renderToolBar(route, shell)}<main><h1>${route}</h1></main>${renderToolFooter()}
        <div id="liveStatus" class="sr" role="status" aria-live="polite" aria-atomic="true"></div>`;
      expect(await violations(html)).toEqual([]);
    });

    it(`${route}: the ? dialog`, async () => {
      const html = `<main><h1>${route}</h1></main>
        <dialog open class="keys-dialog" aria-labelledby="keysTitle">${renderShortcutDialog(route)}</dialog>`;
      expect(await violations(html)).toEqual([]);
    });
  }

  it("the ? button has an accessible name and announces its shortcut", () => {
    document.body.innerHTML = renderToolBar("challenge", shell);
    const btn = document.getElementById("keysBtn")!;
    expect(btn.textContent).toContain("Keyboard shortcuts");
    expect(btn.getAttribute("aria-keyshortcuts")).toBe("?");
    expect(btn.getAttribute("aria-haspopup")).toBe("dialog");
  });
});
