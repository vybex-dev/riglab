// Phase 4, step 3: when did the robot fail, and WHY?
//
// The guide names four reasons. A run is stopped at the first one that fires:
//
//   head_or_torso_hit  the head or the torso touches the ground / a stair (feet and arms may touch)
//   tilt               the body leans more than 70 degrees from upright
//                      (the same rule as training's `fell_over` and the Kaggle scorers, so a fall
//                      here means what a fall there means)
//   too_low            the torso origin stays below 0.20 m above the ground (normal standing: 0.355)
//   stuck              it was asked to walk but made no new progress for 10 seconds
//                      (progress = the furthest point reached, so stepping back and trying again
//                      a stair again and again does not count as progress)
//
// Every number is in FALL_RULES, so Phase 6 can compare Kaggle and browser falls at the same rules.
import type { MainModule, MjData, MjModel } from "@mujoco/mujoco";

export type FallReason = "head_or_torso_hit" | "tilt" | "too_low" | "stuck";

export type Verdict = {
  reason: FallReason;
  /** One sentence a person can read. */
  detail: string;
  time: number; // seconds since the run started
  x: number; // torso position (m)
  y: number;
  z: number;
};

export const FALL_RULES = {
  tiltDeg: 70, // same as mjlab fell_over
  lowM: 0.2, // torso origin above the ground; the torso box reaches 5 cm below its origin
  lowSeconds: 0.3, // must stay low this long (a quick stumble is not a fall)
  hitSeconds: 0.04, // head/torso contact must last this long (2 decisions)
  stuckWindowS: 10, // look back this many seconds ...
  stuckMinFraction: 0.2, // ... its furthest point must have grown by at least this part of the asked distance
  stuckMinSpeed: 0.2, // only check while the asked speed is at least this (m/s)
} as const;

const TOUCHY_GEOMS = ["torso_geom", "head_geom"];

export class FallDetector {
  private readonly mujoco: MainModule;
  private readonly model: MjModel;
  private readonly data: MjData;
  private readonly touchy: number[];
  private hitSince = -1;
  private lowSince = -1;
  private history: { t: number; best: number; cmd: number }[] = [];
  private best = -Infinity; // furthest x reached so far

  constructor(mujoco: MainModule, model: MjModel, data: MjData) {
    this.mujoco = mujoco;
    this.model = model;
    this.data = data;
    this.touchy = TOUCHY_GEOMS.map((n) => mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM.value, n));
    if (this.touchy.some((g) => g < 0)) throw new Error("riglab.xml needs geoms named torso_geom and head_geom");
  }

  reset() {
    this.hitSince = -1;
    this.lowSince = -1;
    this.history = [];
    this.best = -Infinity;
  }

  /** Which of head/torso touches the ground right now, and what does it touch? (null = nothing) */
  private touching(): { part: string; what: string } | null {
    const n = this.data.ncon;
    for (let i = 0; i < n; i++) {
      const c = this.data.contact.get(i);
      if (!c) continue;
      const a = c.geom1;
      const b = c.geom2;
      c.delete?.();
      for (const [mine, other] of [[a, b], [b, a]]) {
        const k = this.touchy.indexOf(mine);
        if (k >= 0 && this.model.geom_bodyid[other] === 0) {
          const what = this.mujoco.mj_id2name(this.model, this.mujoco.mjtObj.mjOBJ_GEOM.value, other) || "the ground";
          return { part: TOUCHY_GEOMS[k] === "head_geom" ? "head" : "torso", what };
        }
      }
    }
    return null;
  }

  /**
   * Call once per decision, after the physics has moved.
   * @param time   seconds since the run started
   * @param upright  cos of the tilt (1 = straight up)
   * @param height   torso height above the ground (m)
   * @param speed    the forward speed we are asking for (m/s)
   */
  check(time: number, upright: number, height: number, speed: number): Verdict | null {
    // Read qpos fresh every time it is needed. Looking at contacts below can make the physics memory
    // grow, which detaches an array grabbed earlier: it would then read as undefined, and one NaN in
    // `best` would switch the "stuck" rule off for the rest of the run.
    const at = (reason: FallReason, detail: string): Verdict => {
      const q = this.data.qpos;
      return {
        reason,
        detail,
        time: Number(time.toFixed(2)),
        x: Number(q[0].toFixed(3)),
        y: Number(q[1].toFixed(3)),
        z: Number(q[2].toFixed(3)),
      };
    };

    // 1. head or torso hit the ground
    const hit = this.touching();
    if (hit) {
      if (this.hitSince < 0) this.hitSince = time;
      if (time - this.hitSince >= FALL_RULES.hitSeconds) return at("head_or_torso_hit", `The ${hit.part} hit the ground (${hit.what}).`);
    } else this.hitSince = -1;

    // 2. too much tilt
    const tilt = (Math.acos(Math.max(-1, Math.min(1, upright))) * 180) / Math.PI;
    if (tilt > FALL_RULES.tiltDeg) return at("tilt", `The body tilted ${tilt.toFixed(0)} degrees (limit ${FALL_RULES.tiltDeg}).`);

    // 3. body too low for a while
    if (height < FALL_RULES.lowM) {
      if (this.lowSince < 0) this.lowSince = time;
      if (time - this.lowSince >= FALL_RULES.lowSeconds)
        return at("too_low", `The torso stayed ${(height * 100).toFixed(0)} cm above the ground (limit ${FALL_RULES.lowM * 100} cm).`);
    } else this.lowSince = -1;

    // 4. stuck: asked to walk, barely moved
    const x = this.data.qpos[0];
    if (Number.isFinite(x)) this.best = Math.max(this.best, x);
    this.history.push({ t: time, best: this.best, cmd: speed });
    while (this.history.length > 1 && time - this.history[1].t >= FALL_RULES.stuckWindowS) this.history.shift();
    const first = this.history[0];
    if (time - first.t >= FALL_RULES.stuckWindowS - 0.05) {
      const slowest = Math.min(...this.history.map((h) => h.cmd));
      if (slowest >= FALL_RULES.stuckMinSpeed) {
        const wanted = slowest * (time - first.t);
        const gained = this.best - first.best;
        if (gained < FALL_RULES.stuckMinFraction * wanted)
          return at("stuck", `No new progress: only ${(gained * 100).toFixed(0)} cm further in ${(time - first.t).toFixed(0)} s while asked for ${(wanted * 100).toFixed(0)} cm.`);
      }
    }
    return null;
  }
}
