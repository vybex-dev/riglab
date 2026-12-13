// Room safety: the only file the Simulator page loads for this tab. It stays tiny on purpose. It listens
// for the tab switch and loads the real tab (roomApp.ts, with three.js, MuJoCo and the policy) the first
// time it is opened. Leaving the tab closes it completely; opening it again starts fresh.
import type { RoomApp } from "./roomApp.ts";

let app: RoomApp | null = null;
let chain: Promise<void> = Promise.resolve(); // open/close one at a time, in order

function setMode(mode: string) {
  chain = chain
    .then(async () => {
      if (mode === "room" && !app) {
        const { startRoomApp } = await import("./roomApp.ts");
        // The person may have left the tab while it was loading: check before showing anything.
        if (current !== "room") return;
        app = await startRoomApp();
        if (current !== "room") {
          const a = app;
          app = null;
          await a.dispose();
        }
      } else if (mode !== "room" && app) {
        const a = app;
        app = null;
        await a.dispose();
      }
    })
    .catch((e) => console.error("room tab:", e));
}

let current = "single";
window.addEventListener("riglab:mode", (e) => {
  current = (e as CustomEvent<{ mode: string }>).detail.mode;
  setMode(current);
});
