// Compare page: two small live charts, drawn on canvas.
//   Distance over time (with the finish line as a dashed rule)
//   Upright over time (with the 70 degree fall limit as a dashed rule)
// Robot A is ink, robot B is blue, the same colours as the lane tags.

const COL = {
  a: "#0b1117",
  b: "#2f6fe4",
  grid: "#e6eaed",
  tick: "#8b95a0",
  text: "#5d6874",
  fall: "#c0281d",
  ok: "#14804a",
};
const FONT = '11px Archivo, -apple-system, "Segoe UI", sans-serif';
const PAD = { l: 34, r: 12, t: 8, b: 20 };

type Pt = { t: number; x: number; u: number };
type End = { t: number; kind: "fell" | "done" };
type Spec = {
  value: (p: Pt) => number;
  yMin: number;
  yMax: number;
  ticks: number[];
  fmt: (v: number) => string;
  rule?: { y: number; label: string; color: string };
};

/** Round a number up to a tidy step (2, 4, 6, 8, 10, 15, 20, ...). */
function niceCeil(v: number): number {
  const steps = [2, 4, 6, 8, 10, 15, 20, 30, 40, 60];
  return steps.find((s) => s >= v) ?? Math.ceil(v / 10) * 10;
}

export class Telemetry {
  private pts: [Pt[], Pt[]] = [[], []];
  private ends: [End | null, End | null] = [null, null];
  private goal: number | null = null;
  private dirty = true;
  private readonly dist: HTMLCanvasElement;
  private readonly up: HTMLCanvasElement;

  constructor(dist: HTMLCanvasElement, up: HTMLCanvasElement) {
    this.dist = dist;
    this.up = up;
    const ro = new ResizeObserver(() => (this.dirty = true));
    ro.observe(dist.parentElement!);
    ro.observe(up.parentElement!);
  }

  reset() {
    this.pts = [[], []];
    this.ends = [null, null];
    this.dirty = true;
  }
  setGoal(goal: number | null) {
    this.goal = goal;
    this.dirty = true;
  }
  push(lane: number, t: number, x: number, u: number) {
    this.pts[lane].push({ t, x: Math.max(0, x), u });
    this.dirty = true;
  }
  end(lane: number, t: number, kind: "fell" | "done") {
    this.ends[lane] = { t, kind };
    this.dirty = true;
  }

  draw() {
    if (!this.dirty) return;
    this.dirty = false;
    const all = [...this.pts[0], ...this.pts[1]];
    const tMax = Math.max(10, Math.ceil((Math.max(0, ...all.map((p) => p.t)) + 0.5) / 5) * 5);
    const xMax = Math.max(0, ...all.map((p) => p.x));
    const yMax = this.goal !== null ? this.goal * 1.04 : niceCeil(Math.max(2, xMax * 1.15));
    const distTicks =
      this.goal !== null
        ? [0, 0.25, 0.5, 0.75, 1].map((k) => k * this.goal!)
        : [0, 0.5, 1].map((k) => k * yMax);
    this.plot(
      this.dist,
      {
        value: (p) => p.x,
        yMin: 0,
        yMax,
        ticks: distTicks,
        fmt: (v) => (v >= 10 ? v.toFixed(0) : v.toFixed(1)),
        rule: this.goal !== null ? { y: this.goal, label: "Finish", color: COL.ok } : undefined,
      },
      tMax,
    );
    this.plot(
      this.up,
      {
        value: (p) => Math.max(0, p.u),
        yMin: 0,
        yMax: 1.04,
        ticks: [0, 0.5, 1],
        fmt: (v) => v.toFixed(1),
        rule: { y: Math.cos((70 * Math.PI) / 180), label: "Fall limit", color: COL.fall },
      },
      tMax,
    );
  }

  private plot(canvas: HTMLCanvasElement, s: Spec, tMax: number) {
    const box = canvas.parentElement!;
    const w = box.clientWidth;
    const h = box.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const g = canvas.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    g.font = FONT;

    const pw = w - PAD.l - PAD.r;
    const ph = h - PAD.t - PAD.b;
    const X = (t: number) => PAD.l + (t / tMax) * pw;
    const Y = (v: number) => PAD.t + ph - ((v - s.yMin) / (s.yMax - s.yMin)) * ph;

    // grid and y labels
    g.lineWidth = 1;
    g.textBaseline = "middle";
    g.textAlign = "right";
    for (const v of s.ticks) {
      const y = Math.round(Y(v)) + 0.5;
      g.strokeStyle = COL.grid;
      g.beginPath();
      g.moveTo(PAD.l, y);
      g.lineTo(w - PAD.r, y);
      g.stroke();
      g.fillStyle = COL.tick;
      g.fillText(s.fmt(v), PAD.l - 6, y);
    }
    // x labels (seconds)
    g.textBaseline = "top";
    g.textAlign = "center";
    const stepT = tMax <= 10 ? 2 : 5;
    for (let t = 0; t <= tMax; t += stepT) {
      g.fillStyle = COL.tick;
      g.fillText(t === 0 ? "0 s" : String(t), X(t), h - PAD.b + 6);
    }

    // reference rule
    if (s.rule) {
      const y = Math.round(Y(s.rule.y)) + 0.5;
      g.save();
      g.setLineDash([4, 4]);
      g.strokeStyle = s.rule.color;
      g.globalAlpha = 0.7;
      g.beginPath();
      g.moveTo(PAD.l, y);
      g.lineTo(w - PAD.r, y);
      g.stroke();
      g.restore();
      g.fillStyle = s.rule.color;
      g.textAlign = "right";
      g.textBaseline = s.rule.y > (s.yMin + s.yMax) / 2 ? "top" : "bottom";
      g.fillText(s.rule.label, w - PAD.r - 2, y + (g.textBaseline === "top" ? 3 : -3));
    }

    // lines: B first so A (ink) is drawn on top where they overlap
    g.save();
    g.beginPath();
    g.rect(PAD.l, PAD.t - 2, pw + 2, ph + 4);
    g.clip();
    for (const lane of [1, 0]) {
      const pts = this.pts[lane];
      if (!pts.length) continue;
      g.strokeStyle = lane === 0 ? COL.a : COL.b;
      g.lineWidth = 2;
      g.lineJoin = "round";
      g.beginPath();
      pts.forEach((p, i) => (i ? g.lineTo(X(p.t), Y(s.value(p))) : g.moveTo(X(p.t), Y(s.value(p)))));
      g.stroke();
    }
    g.restore();

    // end markers
    for (const lane of [1, 0]) {
      const e = this.ends[lane];
      const pts = this.pts[lane];
      if (!e || !pts.length) continue;
      const p = pts[pts.length - 1];
      g.fillStyle = e.kind === "fell" ? COL.fall : COL.ok;
      g.strokeStyle = "#fff";
      g.lineWidth = 2;
      g.beginPath();
      g.arc(X(p.t), Y(s.value(p)), 4.5, 0, Math.PI * 2);
      g.stroke();
      g.fill();
    }
  }
}
