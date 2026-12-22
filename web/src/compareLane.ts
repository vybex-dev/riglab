import { emptyStats } from "./coach.ts";
// Per-lane worker simulation, OffscreenCanvas 3D stage, telemetry ring, and outcome scoring for Compare mode.
import type { Challenge } from "./challenge.ts";
import type { Verdict } from "./fallDetector.ts";
import { REASON_TEXT } from "./crashLog.ts";
import type { CameraViewName, SphericalPose } from "./orbitCamera.ts";
import type { OrtBackend } from "./ortEp.ts";
import type { PolicySpec } from "./policyRunner.ts";
import { FLAG_DONE } from "./ringBuffer.ts";
import { SimClient } from "./simClient.ts";

export const $ = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;
export const cap1 = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
export const SLOT = ["A", "B"] as const;

export type Kind = "finished" | "survived" | "fell";
export type Res = { kind: Kind; time: number; dist: number; reason?: string };
export type Outcome = {
  tone: "idle" | "live" | "win" | "loss" | "level";
  head: string;
  sub: string;
  lead: 0 | 1 | null;
  final: boolean;
};

export type LaneContext = {
  baseXml: string;
  spec: PolicySpec;
  reduceMotion: boolean;
  isRunning: () => boolean;
  getSimTime: () => number;
  getShoveN: () => number;
  getShowScan: () => boolean;
  getPushBanner: () => { text: string; until: number };
  onLeaderChange: (idx: number) => void;
  onEpSelected?: (info: { backend: OrtBackend; shared: boolean; offscreen: boolean }) => void;
  onTelemetrySample?: (laneIdx: number, t: number, x: number, upright: number) => void;
  onTelemetryEnd?: (laneIdx: number, t: number, kind: "fell" | "done") => void;
  onLaneDone?: (laneIdx: number) => void;
  onError?: (laneIdx: number, msg: string) => void;
};

export class Lane {
  readonly view: HTMLElement;
  readonly key: string;
  readonly idx: number;
  readonly hud: HTMLElement;
  client!: SimClient;

  goalX: number | null = null;
  verdict: Verdict | null = null;
  finishedAt: number | null = null;
  stoppedAtCap = false;
  lastShove = -9;
  time = 0;
  x = 0;
  vx = 0;
  upright = 1;
  height = 0.36;
  stats = emptyStats();

  private readonly el = new Map<string, HTMLElement>();
  private readonly ctx: LaneContext;
  private ended = false;
  private policyBytes: Uint8Array | null = null;
  private policyName = "";

  private constructor(view: HTMLElement, key: string, idx: number, ctx: LaneContext) {
    this.view = view;
    this.key = key;
    this.idx = idx;
    this.ctx = ctx;
    this.hud = $(`hud${key.toUpperCase()}`);
    for (const id of [
      "state",
      "why",
      "time",
      "dist",
      "speed",
      "up",
      "h",
      "prog",
      "push",
    ]) {
      this.el.set(id, $(`${key}-${id}`));
    }
  }

  static async create(view: HTMLElement, key: string, idx: number, ctx: LaneContext): Promise<Lane> {
    const lane = new Lane(view, key, idx, ctx);
    lane.client = await SimClient.create({
      stageEl: view,
      baseXml: ctx.baseXml,
      spec: ctx.spec,
      mode: "compare",
      reduceMotion: ctx.reduceMotion,
      handlers: {
        onCameraInteract: () => ctx.onLeaderChange(idx),
        onEpSelected: (info) => ctx.onEpSelected?.(info),
        onVerdict: (ev) => {
          lane.drain();
          lane.verdict = ev.verdict;
          lane.time = ev.verdict.time;
          lane.x = ev.verdict.x;
          if (!lane.ended) {
            lane.ended = true;
            ctx.onTelemetrySample?.(idx, ev.verdict.time, Math.max(0, ev.verdict.x), lane.upright);
            ctx.onTelemetryEnd?.(idx, ev.verdict.time, "fell");
          }
          ctx.onLaneDone?.(idx);
        },
        onFinished: (ev) => {
          lane.drain();
          if (lane.finishedAt === null) {
            lane.finishedAt = ev.time;
            lane.time = ev.time;
          }
          if (!lane.ended) {
            lane.ended = true;
            ctx.onTelemetrySample?.(idx, ev.time, Math.max(0, lane.x), lane.upright);
            ctx.onTelemetryEnd?.(idx, ev.time, "done");
          }
          ctx.onLaneDone?.(idx);
        },
        onStopped: () => {
          lane.drain();
          lane.stoppedAtCap = true;
          ctx.onLaneDone?.(idx);
        },
        onError: (msg) => ctx.onError?.(idx, msg),
      },
    });
    return lane;
  }

  /** Compatibility accessor for compareBench/resOf. */
  get runner(): { time: number } {
    return { time: this.time };
  }

  get done(): boolean {
    return !!this.verdict || this.finishedAt !== null || this.stoppedAtCap;
  }

  async loadPolicy(bytes: Uint8Array, name: string, validate = false) {
    this.policyBytes = bytes;
    this.policyName = name;
    return this.client.loadPolicy(bytes, name, validate);
  }

  async build(c: Challenge, spd: number) {
    if (this.policyBytes && !this.client.backend) {
      await this.client.loadPolicy(this.policyBytes, this.policyName, false);
    }
    const res = await this.client.loadChallenge(c, { showScan: this.ctx.getShowScan() });
    this.goalX = res.goalX;
    this.reset(spd);
  }

  reset(spd: number) {
    this.verdict = null;
    this.finishedAt = null;
    this.stoppedAtCap = false;
    this.ended = false;
    this.lastShove = -9;
    this.time = 0;
    this.x = 0;
    this.vx = 0;
    this.upright = 1;
    this.height = 0.36;
    this.stats = emptyStats();
    this.client.reset(spd);
    this.client.setCommand({ speed: spd });
    this.client.setShowScan(this.ctx.getShowScan());
  }

  setRunning(on: boolean) {
    if (on && this.done) return;
    this.client.setRunning(on);
  }

  setSpeed(spd: number) {
    this.client.setCommand({ speed: spd });
  }

  setRate(rate: number) {
    this.client.setRate(rate);
  }

  setMaxSim(maxSim: number | null) {
    this.client.setMaxSim(maxSim);
  }

  setAutoShove(everyS: number, forceN: number) {
    this.client.setAutoShove(everyS, forceN);
  }

  shove(forceN: number, decisions = 5) {
    if (this.done) return;
    this.lastShove = this.time;
    this.client.shove(forceN, decisions);
  }

  setShowScan(show: boolean) {
    this.client.setShowScan(show);
  }

  setView(name: CameraViewName) {
    this.client.setView(name);
  }

  zoom(d: number) {
    this.client.zoom(d);
  }

  getCameraPose(): SphericalPose {
    return this.client.getCameraPose();
  }

  setCameraPose(pose: SphericalPose) {
    this.client.setCameraPose(pose);
  }

  drain() {
    this.client.drainRing((f) => {
      this.time = f.time;
      this.x = f.x;
      this.vx = f.vx;
      this.upright = f.upright;
      this.height = f.height;
      const isDone = (f.flags & FLAG_DONE) !== 0;
      // skip the first second, while the robot is still getting going
      if (!isDone && f.time > 1) {
        const s = this.stats;
        s.n++;
        s.vx += f.vx;
        s.h += f.height;
        s.h2 += f.height ** 2;
        s.tilt += 1 - f.upright;
      }
      if (f.steps > 0 && (f.steps % 5 === 0 || isDone)) {
        this.ctx.onTelemetrySample?.(this.idx, f.time, Math.max(0, f.x), f.upright);
      }
    });
  }

  get tone(): "idle" | "run" | "fell" | "done" {
    return this.verdict
      ? "fell"
      : this.finishedAt !== null
        ? "done"
        : this.ctx.isRunning() && this.ctx.getSimTime() > 0
          ? "run"
          : "idle";
  }

  private text(id: string, v: string) {
    const e = this.el.get(id)!;
    if (e.textContent !== v) e.textContent = v;
  }

  /** Update lane HUD and advance camera tween; returns current camera pose for camera linking. */
  frame(now: number, sharedPose: SphericalPose | null): SphericalPose {
    if (sharedPose) {
      this.client.setCameraPose(sharedPose);
    } else {
      this.client.tickCamera(now);
    }
    this.drain();

    const simTime = this.ctx.getSimTime();
    const tone = this.tone;
    if (this.hud.dataset.tone !== tone) this.hud.dataset.tone = tone;
    let label = "Ready";
    if (this.verdict) label = `Fell at ${this.verdict.time.toFixed(1)} s`;
    else if (this.finishedAt !== null) label = `Finished in ${this.finishedAt.toFixed(1)} s`;
    else if (tone === "run") label = "Walking";
    else if (simTime > 0) label = "Paused";
    this.text("state", label);

    const why = this.el.get("why")!;
    why.hidden = !this.verdict;
    if (this.verdict) {
      this.text("why", cap1(REASON_TEXT[this.verdict.reason]));
      why.title = this.verdict.detail;
    }

    this.text("time", this.time.toFixed(1));
    this.text("dist", Math.max(0, this.x).toFixed(2));
    this.text("speed", Math.max(0, this.vx).toFixed(2));
    this.text("up", this.upright.toFixed(2));
    this.text("h", Math.max(0, this.height).toFixed(2));
    this.el.get("prog")!.style.width = this.goalX
      ? `${Math.max(0, Math.min(1, this.x / this.goalX)) * 100}%`
      : "0%";

    const pushEl = this.el.get("push")!;
    const banner = this.ctx.getPushBanner();
    const showPush =
      (!this.done && this.time - this.lastShove < 0.5 && this.lastShove >= 0) ||
      performance.now() < banner.until;
    if (showPush) {
      pushEl.textContent = performance.now() < banner.until ? banner.text : "Shoved";
    }
    pushEl.classList.toggle("on", showPush);

    return this.client.getCameraPose();
  }

  async dispose() {
    await this.client.dispose();
  }
}

export const resOf = (l: Lane): Res => ({
  kind: l.verdict ? "fell" : l.finishedAt !== null ? "finished" : "survived",
  time: l.verdict ? l.verdict.time : (l.finishedAt ?? l.time),
  dist: Math.max(0, l.x),
  reason: l.verdict ? REASON_TEXT[l.verdict.reason] : undefined,
});

/** 0 = A is better, 1 = B is better, null = level. Finished beats still standing beats fell. */
export function better(a: Res, b: Res): 0 | 1 | null {
  const rank = { finished: 2, survived: 1, fell: 0 } as const;
  if (a.kind !== b.kind) return rank[a.kind] > rank[b.kind] ? 0 : 1;
  if (a.kind === "finished")
    return Math.abs(a.time - b.time) < 0.05 ? null : a.time < b.time ? 0 : 1;
  if (Math.abs(a.dist - b.dist) > 0.05) return a.dist > b.dist ? 0 : 1;
  if (a.kind === "fell" && Math.abs(a.time - b.time) > 0.2)
    return a.time > b.time ? 0 : 1;
  return null;
}

export function computeOutcome(
  lanes: Lane[],
  simTime: number,
  running: boolean,
  shortName: (i: number) => string,
): Outcome {
  const [a, b] = lanes;
  if (!simTime)
    return {
      tone: "idle",
      head: "Same ground, same shoves",
      sub: "Press Run both to start the test. Both robots get every command at the same moment.",
      lead: null,
      final: false,
    };
  const ra = resOf(a),
    rb = resOf(b),
    w = better(ra, rb),
    gap = Math.abs(ra.dist - rb.dist);
  const final = a.done && b.done;
  const N = (i: number) => `${SLOT[i]} (${shortName(i)})`;
  if (!final) {
    const parts = [a, b].flatMap((l, i) =>
      l.verdict
        ? [`${N(i)} fell at ${l.verdict.time.toFixed(1)} s`]
        : l.finishedAt !== null
          ? [`${N(i)} finished in ${l.finishedAt.toFixed(1)} s`]
          : [],
    );
    const head =
      w === null
        ? "Level so far"
        : `${SLOT[w]} leads${ra.kind === rb.kind && gap > 0.05 ? ` by ${gap.toFixed(2)} m` : ""}`;
    return {
      tone: "live",
      head,
      sub: parts.join(". ") || (running ? "Both still walking." : "Paused."),
      lead: w,
      final: false,
    };
  }
  if (ra.kind === "finished" && rb.kind === "finished")
    return w === null
      ? {
          tone: "level",
          head: "Dead heat",
          sub: `Both finished in about ${ra.time.toFixed(1)} s.`,
          lead: null,
          final: true,
        }
      : {
          tone: "win",
          head: `${SLOT[w]} wins by ${Math.abs(ra.time - rb.time).toFixed(1)} s`,
          sub: `${N(0)} ${ra.time.toFixed(1)} s, ${N(1)} ${rb.time.toFixed(1)} s.`,
          lead: w,
          final: true,
        };
  if (ra.kind === "fell" && rb.kind === "fell")
    return {
      tone: w === null ? "level" : "loss",
      head:
        w === null ? "Both fell together" : `Both fell. ${SLOT[w]} got further`,
      sub: `${N(0)} fell at ${ra.time.toFixed(1)} s (${ra.dist.toFixed(2)} m). ${N(1)} fell at ${rb.time.toFixed(1)} s (${rb.dist.toFixed(2)} m).`,
      lead: w,
      final: true,
    };
  if (ra.kind === "survived" && rb.kind === "survived")
    return {
      tone: w === null ? "level" : "win",
      head: w === null ? "Both stayed up" : `${SLOT[w]} got further`,
      sub: `${N(0)} ${ra.dist.toFixed(2)} m, ${N(1)} ${rb.dist.toFixed(2)} m.`,
      lead: w,
      final: true,
    };
  const f = ra.kind === "fell" ? 0 : 1;
  const [rw, rl] = f === 0 ? [rb, ra] : [ra, rb];
  return {
    tone: "win",
    head: `${SLOT[1 - f]} wins`,
    sub: `${N(1 - f)} ${rw.kind === "finished" ? `finished in ${rw.time.toFixed(1)} s` : "stayed on its feet"}. ${N(f)} fell at ${rl.time.toFixed(1)} s: ${rl.reason}.`,
    lead: (1 - f) as 0 | 1,
    final: true,
  };
}
