// Room safety, step 7: one run of the robot in one room.
//
// A RoomSim owns everything for one run: the MuJoCo model of the room, the people, the policy runner,
// the pilot, the fall detector and the collision monitor. `step()` advances ONE policy decision (20 ms).
// The live view calls it from its animation loop; batches (stage 2) call it in a plain loop. The same
// code runs both, so what you watch is what gets counted.
//
// A room run never touches the crash log: falls here are plain results, not saved crashes.
import { FallDetector, type Verdict } from "./fallDetector.ts";
import { PolicyRunner, type Infer, type PolicySpec } from "./policyRunner.ts";
import { Crowd } from "./roomPeople.ts";
import { placeOf, type FloorPlace } from "./roomFloors.ts";
import { PILOT, PathPilot, carefulLimit, type Caution, type Command, type PolicyName } from "./roomPilot.ts";
import { Path } from "./roomPlan.ts";
import type { RoomLayout } from "./roomLayout.ts";
import { RoomMonitor } from "./roomMonitor.ts";
import { buildRoomBody, placeRobot, writePeople, type RoomBody } from "./roomWorld.ts";

export const POLICY_DT = 0.02;

export type Outcome = "running" | "arrived" | "fell" | "timeout";

export type RoomSimOptions = {
  baseXml: string;
  spec: PolicySpec;
  infer: Infer;
  layout: RoomLayout;
  nPeople: number;
  /** Seed for the people's walk (usually the same as the layout's seed). */
  seed: number;
  /** NAIVE ignores people; CAREFUL slows or stops for people in front. Default NAIVE. */
  policy?: PolicyName;
  /** Keep a recording (25 frames per second) for replay. */
  record?: boolean;
  /** Redraw the 3D meshes every decision. Batches switch this off. Default true. */
  draw?: boolean;
};

/** A run recorded for replay: per frame, time, the robot's full qpos, then every person's x and y. */
export type Recording = { stride: number; count: number; data: Float32Array; nq: number; nPeople: number };

const yawOf = (q: ArrayLike<number>) => Math.atan2(2 * (q[3] * q[6] + q[4] * q[5]), 1 - 2 * (q[5] * q[5] + q[6] * q[6]));

export class RoomSim {
  readonly layout: RoomLayout;
  readonly rb: RoomBody;
  readonly runner: PolicyRunner;
  /** Rebuilt by reset(), so people start from their first positions again. */
  crowd: Crowd;
  monitor: RoomMonitor;
  readonly detector: FallDetector;
  readonly pilot: PathPilot;
  readonly path: Path;
  /** Seconds after which a run that has not arrived counts as a timeout. */
  readonly timeLimit: number;
  readonly nPeople: number;
  readonly seed: number;

  outcome: Outcome = "running";
  verdict: Verdict | null = null;
  /** Time the run ended (s), or null while running. */
  endedAt: number | null = null;
  last: Command = { speed: 0, turn: 0, reached: false, error: 0, offPath: 0 };
  /** What CAREFUL last decided (always limit 1 for NAIVE). */
  caution: Caution = { limit: 1, person: -1, dist: Infinity };
  policy: PolicyName;
  recording: Recording | null = null;
  /** True once the robot has got up onto the second floor (always false without one). */
  reachedUpper = false;
  private readonly draw: boolean;
  private readonly wantRecord: boolean;
  private decisions = 0;

  private constructor(layout: RoomLayout, rb: RoomBody, runner: PolicyRunner, crowd: Crowd, o: RoomSimOptions) {
    const seed = o.seed;
    this.policy = o.policy ?? "naive";
    this.draw = o.draw ?? true;
    this.wantRecord = o.record ?? false;
    this.layout = layout;
    this.seed = seed;
    this.nPeople = crowd.people.length;
    this.rb = rb;
    this.runner = runner;
    this.crowd = crowd;
    this.monitor = new RoomMonitor(rb);
    this.detector = new FallDetector(rb.body.mujoco, rb.body.model, rb.body.data);
    this.path = new Path(layout.path);
    this.pilot = new PathPilot(this.path, layout.goal, layout.climb);
    this.timeLimit = 20 + (3 * this.path.length) / PILOT.cruise;
  }

  static async create(o: RoomSimOptions): Promise<RoomSim> {
    const crowd = new Crowd(o.layout, o.nPeople, o.seed);
    const rb = await buildRoomBody(o.baseXml, o.layout, crowd.people.length);
    const runner = new PolicyRunner(rb.body.mujoco, rb.body.model, rb.body.data, o.spec, o.infer);
    const sim = new RoomSim(o.layout, rb, runner, crowd, o);
    sim.reset();
    return sim;
  }

  get time(): number {
    return this.runner.time;
  }
  get pose() {
    const q = this.rb.body.data.qpos;
    return { x: q[0], y: q[1], yaw: yawOf(q) };
  }
  get distanceToGoal(): number {
    const p = this.pose;
    return Math.hypot(this.layout.goal.x - p.x, this.layout.goal.y - p.y);
  }
  /** Where the robot is: on the ground floor, on the stairs or ramp, or on the second floor. */
  get place(): FloorPlace {
    return placeOf(this.layout.floors, this.pose);
  }
  /** The floor the robot is standing on (null while it is on the stairs or ramp). */
  get floor(): 0 | 1 | null {
    const p = this.place;
    return p === "ground" ? 0 : p === "upper" ? 1 : null;
  }
  /** Horizontal speed of the torso (m/s). */
  get speed(): number {
    const v = this.rb.body.data.qvel;
    return Math.hypot(v[0], v[1]);
  }

  /** Back to the start: same room, people back at their first positions, counters at zero. */
  reset() {
    this.crowd = new Crowd(this.layout, this.nPeople, this.seed);
    this.monitor = new RoomMonitor(this.rb);
    this.runner.reset();
    placeRobot(this.rb, this.layout);
    writePeople(this.rb, this.crowd);
    this.rb.body.mujoco.mj_forward(this.rb.body.model, this.rb.body.data);
    this.rb.body.redraw();
    this.rb.guard.flush();
    this.pilot.reset();
    this.caution = { limit: 1, person: -1, dist: Infinity };
    this.decisions = 0;
    this.reachedUpper = false;
    this.startRecording();
    this.detector.reset();
    this.outcome = "running";
    this.verdict = null;
    this.endedAt = null;
  }

  /** One decision (20 ms). Does nothing once the run has ended. */
  async step(): Promise<void> {
    if (this.outcome !== "running") return;
    const { runner, rb } = this;
    this.crowd.step(POLICY_DT);
    writePeople(rb, this.crowd);

    this.caution = this.policy === "careful" ? carefulLimit(this.pose, this.crowd.people, this.floor) : { limit: 1, person: -1, dist: Infinity };
    this.last = this.pilot.command(this.pose, this.caution.limit);
    runner.command[0] = this.last.speed;
    runner.command[1] = 0;
    runner.command[2] = this.last.turn;
    await runner.decide();

    const t = runner.time;
    if (this.floor === 1) this.reachedUpper = true;
    this.monitor.update(t, this.crowd, this.floor);
    if (this.draw) rb.body.redraw();
    this.decisions++;
    if (this.decisions % 2 === 0) this.record(t);

    const st = runner.status();
    // The "stuck" rule of FallDetector measures progress along x only, which is meaningless in a room,
    // so it is switched off by passing speed 0. A run that makes no progress ends as a timeout instead.
    const v = this.detector.check(t, st.upright, st.height, 0);
    rb.guard.flush(); // the contact-list copies made by decide(), the monitor and the detector
    if (v) {
      this.finish("fell", t, v);
    } else if (this.last.reached || this.distanceToGoal <= PILOT.arriveDist) {
      this.finish("arrived", t);
    } else if (t >= this.timeLimit) {
      this.finish("timeout", t);
    }
  }

  private startRecording() {
    if (!this.wantRecord) return;
    const nq = this.rb.body.model.nq;
    const n = this.crowd.people.length;
    const stride = 1 + nq + 2 * n;
    const capacity = Math.ceil(this.timeLimit / (2 * POLICY_DT)) + 4;
    this.recording = { stride, count: 0, data: new Float32Array(stride * capacity), nq, nPeople: n };
    this.record(0);
  }

  private record(t: number) {
    const r = this.recording;
    if (!r || r.count * r.stride + r.stride > r.data.length) return;
    const o = r.count * r.stride;
    r.data[o] = t;
    const q = this.rb.body.data.qpos;
    for (let i = 0; i < r.nq; i++) r.data[o + 1 + i] = q[i];
    this.crowd.people.forEach((p, i) => {
      r.data[o + 1 + r.nq + 2 * i] = p.x;
      r.data[o + 2 + r.nq + 2 * i] = p.y;
    });
    r.count++;
  }

  private finish(outcome: Outcome, t: number, verdict: Verdict | null = null) {
    this.outcome = outcome;
    this.verdict = verdict;
    this.endedAt = t;
    this.monitor.finish(t);
    this.record(t);
  }

  /** Free the MuJoCo memory. */
  dispose() {
    this.rb.guard.flush();
    this.rb.body.dispose();
  }
}

