// Upload a house plan or maze picture, correct the detected walls, then send it to the robot.
import { cellPt, distances, explore, MAP_CELL, shortestPath, walkable, withoutLoops, type MapKind, type MapPlan, type Trial } from "./roomMap.ts";

export async function readPicture(file: File, kind: MapKind, longSide: number): Promise<MapPlan> {
  const img = await createImageBitmap(file);
  const k = Math.min(1, 800 / Math.max(img.width, img.height));
  const c = document.createElement("canvas");
  c.width = Math.round(img.width * k);
  c.height = Math.round(img.height * k);
  const g = c.getContext("2d")!;
  g.drawImage(img, 0, 0, c.width, c.height);
  const px = g.getImageData(0, 0, c.width, c.height).data;
  const isWall = (x: number, y: number) => {
    const i = 4 * (y * c.width + x);
    const [r, gr, b] = [px[i], px[i + 1], px[i + 2]];
    if (kind === "maze") return gr > 50 && gr > r * 1.05 && gr > b * 1.25; // hedge green
    const lum = (r + gr + b) / 3;
    return lum > 50 && lum < 135 && Math.max(r, gr, b) - Math.min(r, gr, b) < 22; // grey wall
  };
  // crop to the walls, so screenshot borders are not part of the room
  const cols = new Array<number>(c.width).fill(0);
  const rows = new Array<number>(c.height).fill(0);
  for (let y = 0; y < c.height; y++)
    for (let x = 0; x < c.width; x++)
      if (isWall(x, y)) {
        cols[x]++;
        rows[y]++;
      }
  const x0 = cols.findIndex((n) => n > c.height * 0.08);
  const x1 = cols.findLastIndex((n) => n > c.height * 0.08) + 1;
  const y0 = rows.findIndex((n) => n > c.width * 0.08);
  const y1 = rows.findLastIndex((n) => n > c.width * 0.08) + 1;
  if (x0 < 0 || y0 < 0 || x1 - x0 < 20 || y1 - y0 < 20) throw new Error("No walls found. Try a clearer, top-down picture.");
  const tall = y1 - y0 > x1 - x0; // the room's long side runs along x
  const size = longSide / Math.max(x1 - x0, y1 - y0); // metres per pixel
  const nx = Math.round(((tall ? y1 - y0 : x1 - x0) * size) / MAP_CELL);
  const ny = Math.round(((tall ? x1 - x0 : y1 - y0) * size) / MAP_CELL);
  const wall = new Uint8Array(nx * ny);
  for (let iy = 0; iy < ny; iy++)
    for (let ix = 0; ix < nx; ix++) {
      let hit = 0;
      for (let a = 0; a < 5; a++)
        for (let b = 0; b < 5; b++) {
          const u = (ix + (a + 0.5) / 5) / nx;
          const v = (iy + (b + 0.5) / 5) / ny;
          const x = tall ? x0 + v * (x1 - x0) : x0 + u * (x1 - x0);
          const y = tall ? y0 + u * (y1 - y0) : y1 - v * (y1 - y0);
          if (isWall(Math.floor(Math.min(c.width - 1, x)), Math.floor(Math.min(c.height - 1, y)))) hit++;
        }
      wall[iy * nx + ix] = hit >= 9 ? 1 : 0;
    }
  const m: MapPlan = { kind, nx, ny, wall, start: 0, goal: 0 };
  autoEnds(m);
  return m;
}

/** Start near the middle (maze) or an end (house); goal = the farthest cell the robot can reach. */
function autoEnds(m: MapPlan) {
  const open = Uint8Array.from(m.wall, (w, i) => {
    const x = i % m.nx;
    const y = Math.floor(i / m.nx);
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) if (x + a < 0 || x + a >= m.nx || y + b < 0 || y + b >= m.ny || m.wall[(y + b) * m.nx + x + a]) return 0;
    return w ? 0 : 1;
  });
  const want = { x: (m.kind === "maze" ? 0.5 : 0.1) * m.nx * MAP_CELL, y: 0 };
  const gap = (i: number) => Math.hypot(cellPt(m, i).x - want.x, cellPt(m, i).y);
  for (let i = 0; i < open.length; i++) if (open[i] && (!open[m.start] || gap(i) < gap(m.start))) m.start = i;
  const d = distances(m, open, m.start);
  const edge = (i: number) => Math.min(i % m.nx, m.nx - 1 - (i % m.nx), Math.floor(i / m.nx), m.ny - 1 - Math.floor(i / m.nx));
  const score = (i: number) => (d[i] < 0 ? -1 : d[i] + (m.kind === "maze" && edge(i) < 3 ? 1e6 : 0));
  m.goal = m.start;
  for (let i = 0; i < open.length; i++) if (score(i) > score(m.goal)) m.goal = i;
}

export function mapPanel(onUse: (m: MapPlan) => void): HTMLElement {
  const el = document.createElement("section");
  el.innerHTML = `<h2>Upload a map</h2>
    <p class="note">Use a top-down house plan (grey walls) or a hedge maze (green walls). Check the walls below and click to fix mistakes.</p>
    <div class="room-row"><select aria-label="Picture type"><option value="house">House plan</option><option value="maze">Maze</option></select>
      <label>Long side (m) <input type="number" min="8" max="24" value="22" style="width:5em"></label></div>
    <input type="file" accept="image/*" aria-label="Map picture">
    <div hidden><div class="room-row"><select aria-label="Click action"><option value="wall">Click adds or removes wall</option><option value="start">Click sets start</option><option value="goal">Click sets goal</option></select></div>
      <canvas style="width:100%;cursor:crosshair;image-rendering:pixelated"></canvas>
      <div class="room-row"><button type="button" class="btn solid"></button></div></div>
    <p class="note" aria-live="polite"></p>`;
  const [kindSel, clickSel] = el.querySelectorAll("select");
  const [sizeIn, fileIn] = el.querySelectorAll("input");
  const canvas = el.querySelector("canvas")!;
  const go = el.querySelector("button")!;
  const editor = canvas.parentElement!;
  const note = el.querySelectorAll("p")[1];
  const S = 8; // canvas pixels per cell
  let m: MapPlan | null = null;
  let timer = 0;

  const draw = (trail: number[] = []) => {
    if (!m) return;
    canvas.width = m.nx * S;
    canvas.height = m.ny * S;
    const g = canvas.getContext("2d")!;
    const box = (i: number, color: string, pad = 0) => {
      g.fillStyle = color;
      g.fillRect((i % m!.nx) * S - pad, (m!.ny - 1 - Math.floor(i / m!.nx)) * S - pad, S + 2 * pad, S + 2 * pad);
    };
    g.fillStyle = "#e9e1cc";
    g.fillRect(0, 0, canvas.width, canvas.height);
    m.wall.forEach((w, i) => w && box(i, "#3d4a3f"));
    trail.forEach((i) => box(i, "#2f7fd0", -2));
    box(m.start, "#1c9a5b", 3);
    box(m.goal, "#d0432f", 3);
  };
  const reset = () => {
    clearTimeout(timer);
    if (m) m.route = undefined;
    go.textContent = m?.kind === "maze" ? "Let the robot explore" : "Find shortest path and build";
    go.disabled = false;
    draw();
  };

  fileIn.onchange = async () => {
    const file = fileIn.files?.[0];
    if (!file) return;
    try {
      const long = Math.min(24, Math.max(8, Number(sizeIn.value) || 22));
      m = await readPicture(file, kindSel.value as MapKind, long);
      editor.hidden = false;
      note.textContent = `Read as ${m.nx * MAP_CELL > 0 ? (m.nx * MAP_CELL).toFixed(1) : long} × ${(m.ny * MAP_CELL).toFixed(1)} m.`;
      reset();
    } catch (e) {
      note.textContent = e instanceof Error ? e.message : "That picture could not be read.";
    }
  };
  kindSel.onchange = () => fileIn.onchange?.(new Event("change"));

  canvas.onclick = (e) => {
    if (!m) return;
    const r = canvas.getBoundingClientRect();
    const ix = Math.min(m.nx - 1, Math.floor(((e.clientX - r.left) / r.width) * m.nx));
    const iy = m.ny - 1 - Math.min(m.ny - 1, Math.floor(((e.clientY - r.top) / r.height) * m.ny));
    const i = iy * m.nx + ix;
    if (clickSel.value === "start") m.start = i;
    else if (clickSel.value === "goal") m.goal = i;
    else {
      const to = m.wall[i] ? 0 : 1; // a 2×2 brush
      for (const a of [0, 1]) for (const b of [0, 1]) if (ix + a < m.nx && iy + b < m.ny) m.wall[i + a + b * m.nx] = to;
    }
    reset();
  };

  go.onclick = () => {
    if (!m) return;
    const map = m;
    const w = walkable(map);
    if (!w) {
      note.textContent = "No way through that the robot fits. Widen a doorway, move start or goal, or use a longer side.";
      return;
    }
    const send = () => onUse({ ...map, wall: map.wall.slice() });
    if (map.kind === "house" || map.route) {
      if (!map.route) {
        const path = shortestPath(map);
        const len = path?.slice(1).reduce((s, p, i) => s + Math.hypot(p.x - path[i].x, p.y - path[i].y), 0) ?? 0;
        note.textContent = `Shortest path: ${len.toFixed(1)} m. Press Run to watch the robot walk it.`;
      }
      return send();
    }
    go.disabled = true;
    const trials = explore(map, w.open);
    const next = () => {
      let t: Trial | void = trials.next().value;
      // show the first tries one by one, then skip ahead
      for (let skip = 0; t && !t.final && t.n > 8 && skip < 49; skip++) t = trials.next().value ?? t;
      if (!t) {
        note.textContent = "Gave up: no stable route after 20000 tries.";
        go.disabled = false;
        return;
      }
      const trail = t.final ? withoutLoops(t.cells) : t.cells;
      draw(trail);
      note.textContent = `Try ${t.n}: ${t.solved ? "found the way out" : "ran out of steps"} after ${((t.cells.length - 1) * MAP_CELL).toFixed(0)} m.`;
      if (!t.final) {
        timer = window.setTimeout(next, 350);
        return;
      }
      map.route = trail.map((i) => cellPt(map, i));
      note.textContent = `Learned the way out in ${t.n} tries: ${((trail.length - 1) * MAP_CELL).toFixed(1)} m. Press the button to build it in 3D.`;
      go.textContent = "Build maze in 3D";
      go.disabled = false;
    };
    next();
  };
  return el;
}
