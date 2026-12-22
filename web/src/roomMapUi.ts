import { NavGrid } from "./roomPlan.ts";
// Upload a house plan or maze picture, correct the detected walls, then send it to the robot.
import { cellPt, distances, MAP_CELL, shortestPath, walkable, mapSize, wallRects, widen, type MapKind, type MapPlan } from "./roomMap.ts";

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

/** The closest cell to the click where the robot can actually stand. */
function nearestFit(m: MapPlan, i: number): number {
  const { L, W } = mapSize(m);
  const grid = new NavGrid(L, W, wallRects(m));
  const to = cellPt(m, i);
  let best = i;
  let gap = Infinity;
  for (let k = 0; k < m.wall.length; k++) {
    const d = Math.hypot(cellPt(m, k).x - to.x, cellPt(m, k).y - to.y);
    if (d < gap && grid.clearanceAt(cellPt(m, k)) >= 0.42) [best, gap] = [k, d];
  }
  return best;
}

/** Start near the middle (maze) or an end (house); goal = the farthest cell the robot can reach. */
export function autoEnds(m: MapPlan) {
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
  const seg = (name: string, label: string, options: [string, string][]) =>
    `<div class="seg" role="radiogroup" aria-label="${label}">${options.map(([v, t], i) => `<label><input type="radio" name="${name}" value="${v}" ${i ? "" : "checked"}><span>${t}</span></label>`).join("")}</div>`;
  el.className = "map-panel";
  el.innerHTML = `<h2>Upload a map</h2>
    ${seg("mapKind", "Picture type", [["house", "House plan"], ["maze", "Maze"]])}
    <label class="drop"><input type="file" accept="image/*" aria-label="Map picture"><b>Choose a picture</b><span>or drop it here. Top view; grey house walls or green hedges.</span></label>
    <label class="side">Longest side <input type="number" min="8" max="40" value="24"> m</label>
    <div hidden>
      <h3>Check the walls</h3>
      ${seg("mapTool", "What a click does", [["wall", "Edit walls"], ["start", "Set start"], ["goal", "Set exit"]])}
      <canvas></canvas>
      <p class="legend"><i class="s"></i>Start <i class="g"></i>Exit <i class="w"></i>Wall</p>
      <h3>How should the robot go?</h3>
      ${seg("mapWalk", "How the robot finds the way", [["explore", "Explore itself"], ["path", "Shortest path"]])}
      <button type="button" class="btn solid wide">Build in 3D</button></div>
    <p class="note" aria-live="polite"></p>`;
  const radios = (name: string) => [...el.querySelectorAll<HTMLInputElement>(`input[name="${name}"]`)];
  const [houseIn, mazeIn] = radios("mapKind");
  const [exploreIn, pathIn] = radios("mapWalk");
  const fileIn = el.querySelector<HTMLInputElement>('input[type="file"]')!;
  const sizeIn = el.querySelector<HTMLInputElement>('input[type="number"]')!;
  const canvas = el.querySelector("canvas")!;
  const go = el.querySelector("button")!;
  const editor = canvas.parentElement!;
  const note = el.querySelector("p.note")!;
  const fileName = el.querySelector(".drop b")!;
  const S = 8; // canvas pixels per cell
  let m: MapPlan | null = null;

  const draw = () => {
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
    box(m.start, "#1c9a5b", 3);
    box(m.goal, "#d0432f", 3);
  };
  const reset = () => {
    go.textContent = "Build in 3D";
    note.textContent = "";
    draw();
  };

  fileIn.onchange = async () => {
    const file = fileIn.files?.[0];
    if (!file) return;
    try {
      const long = Math.min(40, Math.max(8, Number(sizeIn.value) || 24));
      const kind: MapKind = mazeIn.checked ? "maze" : "house";
      // if a passage is too tight for the robot at this size, enlarge until there is a way through
      let used = long;
      // passages are built wider than drawn; only if that is still too tight is the whole map enlarged
      const load = async () => {
        const map = await readPicture(file, kind, used);
        for (let pass = 0; pass < (kind === "maze" ? 2 : 1); pass++) {
          if (pass === 0 ? kind !== "maze" : walkable(map)) continue;
          widen(map);
          autoEnds(map);
        }
        return map;
      };
      m = await load();
      while (!walkable(m) && used < 40) {
        used = Math.min(40, used + 4);
        m = await load();
      }
      sizeIn.value = String(used);
      editor.hidden = false;
      fileName.textContent = file.name;
      // a maze starts on exploring, a house on the ready path
      (m.kind === "maze" ? exploreIn : pathIn).checked = true;
      reset();
      note.textContent = `Read as ${(m.nx * MAP_CELL).toFixed(1)} × ${(m.ny * MAP_CELL).toFixed(1)} m.${used > long ? " Made larger than you asked, so the robot fits through." : ""}${walkable(m) ? "" : " There is still no way through: open up the blocked passage with Edit walls."}`;
    } catch (e) {
      note.textContent = e instanceof Error ? e.message : "That picture could not be read.";
    }
  };
  houseIn.onchange = mazeIn.onchange = sizeIn.onchange = () => fileIn.onchange?.(new Event("change"));

  exploreIn.onchange = pathIn.onchange = reset;

  const tool = () => radios("mapTool").find((r) => r.checked)?.value;

  canvas.onclick = (e) => {
    if (!m) return;
    const r = canvas.getBoundingClientRect();
    const ix = Math.min(m.nx - 1, Math.floor(((e.clientX - r.left) / r.width) * m.nx));
    const iy = m.ny - 1 - Math.min(m.ny - 1, Math.floor(((e.clientY - r.top) / r.height) * m.ny));
    const i = iy * m.nx + ix;
    if (tool() === "start" || tool() === "goal") {
      const at = nearestFit(m, i);
      if (tool() === "start") m.start = at;
      else m.goal = at;
    } else {
      const to = m.wall[i] ? 0 : 1; // a 2×2 brush
      for (const a of [0, 1]) for (const b of [0, 1]) if (ix + a < m.nx && iy + b < m.ny) m.wall[i + a + b * m.nx] = to;
    }
    reset();
  };

  go.onclick = () => {
    if (!m) return;
    // edited or hand-placed ends can leave a tight spot: widen once more before giving up
    if (!walkable(m)) {
      widen(m);
      draw();
    }
    if (!walkable(m)) {
      note.textContent = "No way through that the robot fits. Widen a doorway, move start or goal, or use a longer side.";
      return;
    }
    if (exploreIn.checked) note.textContent = "Press Run. The robot will explore until it finds the exit (red).";
    else {
      const path = shortestPath(m);
      const len = path?.slice(1).reduce((s, p, i) => s + Math.hypot(p.x - path[i].x, p.y - path[i].y), 0) ?? 0;
      note.textContent = `Shortest path: ${len.toFixed(1)} m. Press Run to watch the robot walk it.`;
    }
    onUse({ ...m, wall: m.wall.slice(), explore: exploreIn.checked });
  };
  return el;
}
