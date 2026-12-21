// Room safety: the only file the Simulator route loads for this tab. It stays tiny on purpose. It listens
// for the tab switch and loads the real tab (roomApp.ts, with three.js, MuJoCo and the policy) the first
// time it is opened. Leaving the tab closes it completely; opening it again starts fresh.
import type { RoomApp } from "./roomApp.ts";
import type { OrtBackend } from "./ortEp.ts";

export function mountRoomTab(onEp?: (info: { backend: OrtBackend }) => void): () => Promise<void> {
  let app: RoomApp | null = null;
  let chain: Promise<void> = Promise.resolve(); // open/close one at a time, in order
  let current = "single";
  let disposed = false;
  // read now: the Simulator rewrites the address bar once its own challenge has loaded
  let link: string | null = location.search;

  function setMode(mode: string) {
    chain = chain
      .then(async () => {
        if (!disposed && mode === "room" && !app) {
          const { startRoomApp } = await import("./roomApp.ts");
          // The person may have left the tab or route while it was loading: check before showing anything.
          if (disposed || current !== "room") return;
          app = await startRoomApp(onEp, link ?? "");
          link = null; // a shared room opens once
          if (disposed || current !== "room") {
            const a = app;
            app = null;
            await a.dispose();
          }
        } else if ((disposed || mode !== "room") && app) {
          const a = app;
          app = null;
          await a.dispose();
        }
      })
      .catch((e) => console.error("room tab:", e));
  }

  const onMode = (e: Event) => {
    current = (e as CustomEvent<{ mode: string }>).detail.mode;
    setMode(current);
  };
  window.addEventListener("riglab:mode", onMode);

  return async () => {
    disposed = true;
    current = "single";
    window.removeEventListener("riglab:mode", onMode);
    setMode("single");
    await chain;
  };
}
