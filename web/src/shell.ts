// Single-entry application shell:
// - Route resolution & lazy code-splitting for the 4 routes (landing, challenge, compare, agent)
// - Shared top bar & footer for tool routes
// - Centralized keyboard shortcut dispatch with unified input-safety guards
// - Shared crash-log store backed by crashLog.ts

import {
  exportText,
  loadCrashes,
  parseImport,
  reviveCrashes,
  saveCrashes,
  type CrashRecord,
} from "./crashLog.ts";

import { GLOBAL_SHORTCUTS, SHORTCUTS, type ShortcutRow } from "./shortcutLegend.ts";

export type RouteName = "landing" | "challenge" | "compare" | "agent";

export type RouteDispose = () => void | Promise<void>;

export type RouteModule = {
  mount: (root: HTMLElement, shell: Shell) => Promise<RouteDispose> | RouteDispose;
};

export type ShortcutOptions = {
  /** Return true when shortcuts should be temporarily ignored (e.g. Room tab or open modal). */
  shouldIgnore?: () => boolean;
};

export type CrashStore = {
  list: () => CrashRecord[];
  refresh: () => CrashRecord[];
  save: (list: CrashRecord[]) => CrashRecord[];
  add: (record: CrashRecord) => CrashRecord[];
  clear: () => CrashRecord[];
  exportText: () => string;
  parseImport: (text: string) => { records: CrashRecord[]; skipped: number };
  revive: (items: unknown) => CrashRecord[];
  subscribe: (fn: (records: CrashRecord[]) => void) => () => void;
};

export type Shell = {
  readonly base: string;
  readonly crashes: CrashStore;
  currentRoute: () => RouteName;
  routeHref: (route: RouteName, search?: string) => string;
  routeSearch: () => string;
  navigate: (route: RouteName, opts?: { search?: string; replace?: boolean }) => Promise<void>;
  registerShortcuts: (handler: (e: KeyboardEvent) => void, opts?: ShortcutOptions) => () => void;
  setDocumentMeta: (title: string, description?: string) => void;
  /** Say something to screen readers without changing what is on screen (polite live region). */
  announce: (message: string) => void;
  /** Open the keyboard shortcut list for the current route. */
  showShortcuts: () => void;
  setInferenceBadge: (info: {
    backend: "webgpu" | "webgl" | "wasm";
    shared?: boolean;
    offscreen?: boolean;
  }) => void;
};

export const LOGO_SVG = `<svg
  width="56.9"
  height="20"
  xmlns="http://www.w3.org/2000/svg"
  viewBox="-3 -816 3081 1083"
  role="img"
  aria-label="riglab"
  class="logo"
  style="display: block; flex: none"
>
  <path
    fill="currentColor"
    d="M67.3 0V-527H190.6L201.6 -438.1H209.4Q221.6 -466.6 242.1 -489.6Q262.6 -512.5 291.9 -525.9Q321.1 -539.2 357.6 -539.2Q375.9 -539.2 392.6 -536.4Q409.3 -533.7 421.9 -528.8V-399.3H354.9Q318.8 -399.3 293.1 -387.8Q267.4 -376.4 251 -355.9Q234.6 -335.4 226.8 -309Q219 -282.7 219 -252.4V0Z M487.3 0V-527H639V0Z M861.7 197.1Q820.5 197.1 784.8 183.7Q749.1 170.4 727.4 142.3Q705.8 114.2 705.8 70.8Q705.8 30.5 732.9 1.1Q759.9 -28.3 800.5 -42.4Q771.2 -57.6 756.6 -82.2Q742 -106.9 742 -136.5Q742 -177.2 770.5 -205.9Q799 -234.6 844.8 -241.7Q805.5 -263.7 782.3 -296.9Q759.1 -330 759.1 -369.5Q759.1 -430 793 -467.4Q826.8 -504.8 890.6 -521.9Q954.4 -539 1044 -539Q1077.9 -539 1108.1 -535.7Q1138.3 -532.5 1164.5 -526.4Q1210.2 -548.1 1231.7 -574.2Q1253.1 -600.3 1256.2 -619.4H1397Q1396.5 -582.1 1380.8 -554.9Q1365.1 -527.7 1336.8 -510Q1308.5 -492.3 1268.3 -483.3Q1297.5 -462.5 1313.2 -433.6Q1328.9 -404.7 1328.9 -368.8Q1328.9 -311.6 1298.7 -273.9Q1268.6 -236.2 1211.8 -217.7Q1155.1 -199.2 1074.3 -199.2H953.7Q925.4 -199.2 910.7 -189.6Q896 -180 896 -162.9Q896 -146.5 910.1 -135.9Q924.1 -125.3 955.7 -125.3H1236.2Q1311.9 -125.3 1352.5 -81.7Q1393.1 -38.2 1393.1 28.8Q1393.1 79 1366.6 116.8Q1340.1 154.7 1295.6 175.9Q1251.2 197.1 1196.3 197.1Z M914.5 99H1181.4Q1197.8 99 1211.2 92.6Q1224.6 86.2 1232.5 73.8Q1240.4 61.3 1240.4 45.2Q1240.4 19.9 1223.5 6.3Q1206.7 -7.3 1183.1 -7.3H917.3Q892 -7.3 875.1 6.2Q858.2 19.7 858.2 44.4Q858.2 69.1 874.2 84.1Q890.1 99 914.5 99Z M1044.3 -294.8Q1106.8 -294.8 1142 -312Q1177.2 -329.1 1177.2 -368.9Q1177.2 -408.8 1142 -426.1Q1106.8 -443.4 1044.3 -443.4Q982.1 -443.4 946.8 -426.1Q911.4 -408.8 911.4 -368.9Q911.4 -341.6 927.3 -325.2Q943.1 -308.7 972.9 -301.8Q1002.7 -294.8 1044.3 -294.8Z M1451.3 0V-724H1603V0Z M1907.4 12Q1865.6 12 1827.6 5Q1789.5 -2 1759.9 -18.9Q1730.3 -35.9 1713.4 -65.7Q1696.5 -95.6 1696.5 -141.5Q1696.5 -202.9 1728.2 -238.9Q1759.9 -274.9 1818 -292.4Q1876.2 -309.8 1955.1 -315.2Q2034.1 -320.6 2127.9 -320.6V-345.7Q2127.9 -375.4 2114.2 -394.1Q2100.6 -412.7 2072.1 -421.4Q2043.5 -430.1 1997.1 -430.1Q1959.3 -430.1 1930.4 -423.9Q1901.4 -417.8 1885.3 -406.1Q1869.2 -394.4 1869.2 -377.1V-366.4H1717.9Q1716.9 -370.6 1716.7 -374.5Q1716.4 -378.4 1716.4 -383.7Q1716.4 -430.4 1749.5 -465.3Q1782.7 -500.3 1846.9 -519.6Q1911.2 -539 2004.6 -539Q2093.7 -539 2154.9 -521.3Q2216.2 -503.6 2247.9 -465.3Q2279.6 -427 2279.6 -364.2V-138.6Q2279.6 -120.3 2288 -110.4Q2296.3 -100.5 2313.4 -100.5H2359.9V-5.4Q2348.5 -0.8 2322.4 5.5Q2296.2 11.8 2263.8 11.8Q2222.5 11.8 2197 1.7Q2171.6 -8.3 2158.6 -25.9Q2145.7 -43.5 2140.5 -65.5H2133Q2107.6 -41.8 2073.3 -24.1Q2038.9 -6.3 1997.2 2.8Q1955.6 12 1907.4 12Z M1950.1 -97.5Q1978.2 -97.5 2009 -104.3Q2039.9 -111.1 2067 -124.2Q2094.2 -137.3 2111 -157Q2127.9 -176.8 2127.9 -202.7V-231Q2035.5 -231 1973.2 -223.4Q1910.8 -215.8 1879.6 -198.2Q1848.3 -180.6 1848.3 -149.9Q1848.3 -129.3 1862.6 -118Q1876.9 -106.7 1900.3 -102.1Q1923.7 -97.5 1950.1 -97.5Z M2752.2 12Q2692.8 12 2642.5 -9.1Q2592.3 -30.2 2557.7 -79.5H2549.8L2537.4 0H2414.4V-724H2566V-463.8H2573.1Q2593.6 -489 2622.4 -505.7Q2651.3 -522.5 2686.2 -530.7Q2721.1 -539 2758.8 -539Q2832.3 -539 2888.3 -509.3Q2944.3 -479.5 2976.1 -418.6Q3008 -357.8 3008 -263.5Q3008 -170.1 2976 -108.8Q2943.9 -47.5 2886.6 -17.7Q2829.3 12 2752.2 12Z M2709.6 -109.7Q2756.9 -109.7 2789 -126.5Q2821.2 -143.3 2837.2 -175.8Q2853.3 -208.2 2853.3 -254.5V-272Q2853.3 -318.5 2837.2 -350.7Q2821.2 -382.9 2789.6 -400.1Q2758.1 -417.3 2710.7 -417.3Q2675.4 -417.3 2648.2 -406.9Q2621.1 -396.5 2602.6 -377.5Q2584 -358.5 2574.6 -330.8Q2565.2 -303.1 2565.2 -268V-257.7Q2565.2 -211.4 2581.7 -178.3Q2598.2 -145.2 2630.6 -127.5Q2663.1 -109.7 2709.6 -109.7Z"
  />
  <circle cx="563.1" cy="-665.3" r="80.4" fill="#f2600c" />
</svg>`;

const TOOL_META: Record<Exclude<RouteName, "landing">, { label: string }> = {
  challenge: { label: "Simulator" },
  compare: { label: "Compare" },
  agent: { label: "Auto agent" },
};

const LOADERS: Record<RouteName, () => Promise<RouteModule>> = {
  landing: () => import("./routes/landing.ts"),
  challenge: () => import("./routes/challengeRoute.ts"),
  compare: () => import("./routes/compareRoute.ts"),
  agent: () => import("./routes/agentRoute.ts"),
};

/** Parse a URL or path/hash into one of the four app routes (plus any embedded query string). */
export function parseRouteUrl(
  pathname: string,
  hash: string,
  search = "",
): { route: RouteName; search: string } {
  const hashClean = hash.replace(/^#/, "");
  const [hashPathRaw, hashQuery] = hashClean.split("?");
  const hashPath = (hashPathRaw || "").replace(/^\/+/, "").replace(/\.html$/, "").toLowerCase();
  const effectiveSearch = search || (hashQuery ? `?${hashQuery}` : "");

  if (hashPath === "challenge" || hashPath === "compare" || hashPath === "agent") {
    return { route: hashPath, search: effectiveSearch };
  }
  if (hashPath === "landing" || hashClean === "/") {
    return { route: "landing", search: effectiveSearch };
  }

  const tail = pathname.split("/").filter(Boolean).pop()?.replace(/\.html$/, "").toLowerCase() ?? "";
  if (tail === "challenge" || tail === "compare" || tail === "agent") {
    return { route: tail, search: effectiveSearch };
  }

  const params = new URLSearchParams(effectiveSearch);
  const qRoute = params.get("route")?.toLowerCase();
  if (qRoute === "challenge" || qRoute === "compare" || qRoute === "agent") {
    return { route: qRoute, search: effectiveSearch };
  }
  if (params.has("pa") || params.has("pb")) {
    return { route: "compare", search: effectiveSearch };
  }
  if (params.has("c") || params.has("course")) {
    return { route: "challenge", search: effectiveSearch };
  }

  return { route: "landing", search: effectiveSearch };
}

/** Build the shared tool header bar once for challenge, compare, and agent. */
export function renderToolBar(active: Exclude<RouteName, "landing">, shell: Shell): string {
  const navItems: { route: RouteName; label: string }[] = [
    { route: "agent", label: "Agent" },
    { route: "compare", label: "Compare" },
    { route: "challenge", label: "Simulator" },
    { route: "landing", label: "Overview" },
  ];
  const links = navItems
    .filter((item) => item.route !== active)
    .map((item) => `<a class="l" href="${shell.routeHref(item.route)}" data-route="${item.route}">${item.label}</a>`)
    .join("");
  return `<header class="bar">
      <a class="brand" href="${shell.routeHref("landing")}" data-route="landing" aria-label="riglab home">${LOGO_SVG}</a>
      <span class="tool">${TOOL_META[active].label}</span>
      <span class="ep-badge" id="epBadge" hidden aria-live="polite"></span>
      <span class="sp"></span>
      <button class="l keys-btn" id="keysBtn" type="button" aria-haspopup="dialog" aria-keyshortcuts="?" title="Keyboard shortcuts (?)">
        <span aria-hidden="true">?</span><span class="sr">Keyboard shortcuts</span>
      </button>
      ${links}
    </header>`;
}

/** Build the shared footer for tool routes. */
export function renderToolFooter(): string {
  return `<footer class="foot">
      <span>Simulation only. Nothing has run on hardware.</span>
      <span class="fr">
        <a href="https://github.com/vybex-dev/riglab">Source</a>
        <a class="powered-by-vybex" href="https://vybex-dev.vercel.app" target="_blank" rel="noopener">
          Powered by <span class="pbv-wordmark">VYBEX</span>
        </a>
      </span>
    </footer>`;
}

const keyCap = (k: string) => `<kbd>${k}</kbd>`;
const legendRows = (rows: ShortcutRow[]) =>
  rows
    .map((r) => `<tr><th scope="row">${r.keys.map(keyCap).join(" ")}</th><td>${r.action}</td></tr>`)
    .join("");

/** The markup of the shortcut dialog for one tool route. Exported so a test can check it. */
export function renderShortcutDialog(route: Exclude<RouteName, "landing">): string {
  return `<h2 id="keysTitle">Keyboard shortcuts</h2>
    <p class="keys-sub">${TOOL_META[route].label}. Shortcuts pause while you type in a field.</p>
    <table class="keys-table"><caption class="sr">Shortcuts for ${TOOL_META[route].label}</caption>
      <tbody>${legendRows(SHORTCUTS[route])}${legendRows(GLOBAL_SHORTCUTS)}</tbody>
    </table>
    <form method="dialog"><button class="keys-close" autofocus>Close</button></form>`;
}

export function startAppShell(root: HTMLElement): Shell {
  const base = import.meta.env.BASE_URL;
  let activeRoute: RouteName = "landing";
  let activeSearch = "";
  let activeDispose: RouteDispose | null = null;
  let activeShortcut: { handler: (e: KeyboardEvent) => void; opts?: ShortcutOptions } | null = null;
  let navSeq = 0;

  // ---- Shared crash-log store
  let cachedCrashes: CrashRecord[] = loadCrashes();
  const crashListeners = new Set<(records: CrashRecord[]) => void>();
  const notifyCrashes = () => {
    for (const fn of crashListeners) fn(cachedCrashes);
  };
  const crashes: CrashStore = {
    list: () => cachedCrashes,
    refresh: () => {
      cachedCrashes = loadCrashes();
      return cachedCrashes;
    },
    save: (list) => {
      cachedCrashes = saveCrashes(list);
      notifyCrashes();
      return cachedCrashes;
    },
    add: (record) => {
      cachedCrashes = saveCrashes([record, ...cachedCrashes]);
      notifyCrashes();
      return cachedCrashes;
    },
    clear: () => {
      cachedCrashes = saveCrashes([]);
      notifyCrashes();
      return cachedCrashes;
    },
    exportText: () => exportText(cachedCrashes),
    parseImport,
    revive: reviveCrashes,
    subscribe: (fn) => {
      crashListeners.add(fn);
      return () => crashListeners.delete(fn);
    },
  };

  // ---- Screen-reader announcements: one polite live region for the whole app. Setting the text
  // to "" first makes a repeated message (two falls in a row) be read out again.
  const live = document.createElement("div");
  live.id = "liveStatus";
  live.className = "sr";
  live.setAttribute("role", "status");
  live.setAttribute("aria-live", "polite");
  live.setAttribute("aria-atomic", "true");
  document.body.appendChild(live);
  let announceTimer = 0;
  const announce = (message: string) => {
    live.textContent = "";
    window.clearTimeout(announceTimer);
    announceTimer = window.setTimeout(() => (live.textContent = message), 60);
  };

  // ---- Keyboard shortcut list ("?")
  let keysDialog: HTMLDialogElement | null = null;
  let keysOpener: HTMLElement | null = null;
  const showShortcuts = () => {
    if (activeRoute === "landing") return;
    keysDialog?.remove();
    keysOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const d = document.createElement("dialog");
    d.className = "keys-dialog";
    d.setAttribute("aria-labelledby", "keysTitle");
    d.innerHTML = renderShortcutDialog(activeRoute);
    d.addEventListener("close", () => {
      d.remove();
      if (keysDialog === d) keysDialog = null;
      keysOpener?.focus();
    });
    d.addEventListener("click", (e) => {
      if (e.target === d) d.close(); // click on the backdrop
    });
    document.body.appendChild(d);
    keysDialog = d;
    d.showModal();
  };
  window.addEventListener("keydown", (e) => {
    if (e.key !== "?" || e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = document.activeElement?.tagName ?? "";
    if (tag === "TEXTAREA" || tag === "SELECT" || tag === "INPUT") return;
    if (keysDialog?.open) {
      keysDialog.close();
      return;
    }
    if (document.querySelector("dialog[open]")) return;
    e.preventDefault();
    showShortcuts();
  });
  document.addEventListener("click", (e) => {
    if ((e.target as Element | null)?.closest("#keysBtn")) showShortcuts();
  });

  // ---- Centralized keyboard shortcut listener (one handler, unified input guard)
  window.addEventListener("keydown", (e) => {
    if (!activeShortcut) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (activeShortcut.opts?.shouldIgnore?.()) return;
    if (document.querySelector("dialog[open]")) return;
    const active = document.activeElement;
    const tag = active?.tagName ?? "";
    const k = e.key.toLowerCase();
    if (tag === "TEXTAREA" || tag === "SELECT") return;
    if (tag === "INPUT" && (active as HTMLInputElement).type !== "range") return;
    if (tag === "BUTTON" && (k === " " || k === "enter")) return;
    activeShortcut.handler(e);
  });

  const routeHref = (route: RouteName, search = "") => {
    const q = search ? (search.startsWith("?") ? search : `?${search}`) : "";
    return route === "landing" ? `${base}${q}` : `${base}${q}#/${route}`;
  };

  const setDocumentMeta = (title: string, description?: string) => {
    document.title = title;
    if (description) {
      let meta = document.querySelector<HTMLMetaElement>('meta[name="description"]');
      if (!meta) {
        meta = document.createElement("meta");
        meta.name = "description";
        document.head.appendChild(meta);
      }
      meta.content = description;
    }
    const theme = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (theme) theme.content = activeRoute === "landing" ? "#eef0f1" : "#eceff2";
  };

  async function mountRoute(route: RouteName, search: string) {
    const seq = ++navSeq;
    activeShortcut = null;
    if (activeDispose) {
      const prev = activeDispose;
      activeDispose = null;
      await prev();
    }
    if (seq !== navSeq) return;

    activeRoute = route;
    activeSearch = search;
    delete document.documentElement.dataset.ready;
    document.body.dataset.route = route;
    document.body.classList.toggle("route-landing", route === "landing");
    document.body.classList.toggle("route-tool", route !== "landing");
    root.textContent = "";

    const mod = await LOADERS[route]();
    if (seq !== navSeq) return;
    const dispose = await mod.mount(root, shell);
    if (seq !== navSeq) {
      await dispose();
      return;
    }
    activeDispose = dispose;
    window.scrollTo(0, 0);
  }

  const navigate: Shell["navigate"] = async (route, opts) => {
    const search = opts?.search ?? "";
    const targetUrl = routeHref(route, search);
    if (opts?.replace) history.replaceState(null, "", targetUrl);
    else if (location.pathname + location.search + location.hash !== targetUrl) {
      history.pushState(null, "", targetUrl);
    }
    await mountRoute(route, search);
  };

  const shell: Shell = {
    base,
    crashes,
    currentRoute: () => activeRoute,
    routeHref,
    routeSearch: () => activeSearch || location.search,
    navigate,
    registerShortcuts: (handler, opts) => {
      activeShortcut = { handler, opts };
      return () => {
        if (activeShortcut?.handler === handler) activeShortcut = null;
      };
    },
    setDocumentMeta,
    announce,
    showShortcuts,
    setInferenceBadge: ({ backend, shared, offscreen }) => {
      const el = document.getElementById("epBadge");
      if (!el) return;
      const labels = { webgpu: "WebGPU", webgl: "WebGL", wasm: "WASM" } as const;
      const parts: string[] = [labels[backend]];
      if (shared !== undefined) parts.push(shared ? "Worker·SAB" : "Worker");
      el.textContent = parts.join(" · ");
      el.dataset.ep = backend;
      el.title =
        `ONNX Runtime: ${labels[backend]} execution provider` +
        (shared !== undefined ? ` | Physics & inference: Web Worker (${shared ? "SharedArrayBuffer ring" : "non-shared fallback"})` : "") +
        (offscreen !== undefined ? ` | Render: ${offscreen ? "OffscreenCanvas" : "Main canvas fallback"}` : "");
      el.hidden = false;
    },
  };

  // Intercept internal route links so mode switches stay in the single-page shell.
  document.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const anchor = (e.target as Element | null)?.closest("a[href]") as HTMLAnchorElement | null;
    if (!anchor) return;
    if (anchor.target && anchor.target !== "_self") return;
    if (anchor.hasAttribute("download")) return;

    const rawHref = anchor.getAttribute("href") ?? "";
    if (!rawHref || rawHref.startsWith("mailto:") || rawHref.startsWith("tel:")) return;

    let url: URL;
    try {
      url = new URL(anchor.href, location.href);
    } catch {
      return;
    }
    if (url.origin !== location.origin) return;
    // Allow landing-page section anchors (#modes, #method, #results, #specs) to scroll natively.
    if (url.hash && !url.hash.startsWith("#/")) return;

    const explicit = anchor.dataset.route as RouteName | undefined;
    const parsed = parseRouteUrl(url.pathname, url.hash, url.search);
    const tail = url.pathname.split("/").filter(Boolean).pop()?.toLowerCase() ?? "";
    const isRouteLink =
      Boolean(explicit) ||
      url.hash.startsWith("#/") ||
      tail === "challenge" ||
      tail === "challenge.html" ||
      tail === "compare" ||
      tail === "compare.html" ||
      tail === "agent" ||
      tail === "agent.html" ||
      url.pathname === base ||
      url.pathname === base + "index.html";

    if (!isRouteLink) return;
    e.preventDefault();
    void navigate(explicit ?? parsed.route, { search: parsed.search });
  });

  const handleHistoryChange = () => {
    const { route, search } = parseRouteUrl(location.pathname, location.hash, location.search);
    if (route === activeRoute && search === activeSearch) return;
    void mountRoute(route, search);
  };
  window.addEventListener("popstate", handleHistoryChange);
  window.addEventListener("hashchange", handleHistoryChange);

  const initial = parseRouteUrl(location.pathname, location.hash, location.search);
  const canonical = routeHref(initial.route, initial.search);
  if (location.pathname + location.search + location.hash !== canonical) {
    history.replaceState(null, "", canonical);
  }
  void mountRoute(initial.route, initial.search);

  return shell;
}
