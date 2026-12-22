import { Explorer } from "./roomExplorer.ts";
// Room safety, step 7: one run of the robot in one room.
import { FallDetector, type Verdict } from "./fallDetector.ts";
import { PolicyRunner, type Infer, type PolicySpec } from "./policyRunner.ts";
import { Crowd } from "./roomPeople.ts";
import { floorOfZ, placeOf, slabZ, type FloorPlace } from "./roomFloors.ts";
import { PILOT, PathPilot, carefulLimit, type Caution, type Command, type PolicyName } from "./roomPilot.ts";
import { Path } from "./roomPlan.ts";
import type { RoomLayout } from "./roomLayout.ts";
import { RoomMonitor } from "./roomMonitor.ts";
import type { FloorIndex } from "./roomSpec.ts";
import { buildRoomBody, placeRobot, writePeople, type RoomBody } from "./roomWorld.ts";

export const POLICY_DT = 0.02;

export type Outcome = "running" | "arrived" | "fell" | "timeout";

export type RoomSimOptions = {
  baseXml: string;
  spec: PolicySpec;
  infer: Infer;
  layout: RoomLayout;
  nPeople: number;
  seed: number;
  policy?: PolicyName;
  record?: boolean;
  draw?: boolean;
};

export type Recording = { stride: number; count: number; data: Float32Array; nq: number; nPeople: number };

const yawOf = (q: ArrayLike<number>) => Math.atan2(2 * (q[3] * q[6] + q[4] * q[5]), 1 - 2 * (q[5] * q[5] + q[6] * q[6]));

export class RoomSim {
  readonly layout: RoomLayout;
  readonly rb: RoomBody;
  readonly runner: PolicyRunner;
  crowd: Crowd;
  monitor: RoomMonitor;
  readonly detector: FallDetector;
  readonly pilot: PathPilot | Explorer;
  /** Set in a maze: the robot explores instead of following a known path. */
  readonly explorer: Explorer | null;
  readonly path: Path;
  readonly timeLimit: number;
  readonly nPeople: number;
  readonly seed: number;

  outcome: Outcome = "running";
  verdict: Verdict | null = null;
  endedAt: number | null = null;
  last: Command = { speed: 0, turn: 0, reached: false, error: 0, offPath: 0 };
  caution: Caution = { limit: 1, person: -1, dist: Infinity };
  policy: PolicyName;
  recording: Recording | null = null;
  /** True once the robot has reached the highest elevated floor in its route. */
  reachedUpper = false;
  readonly reachedFloors = new Set<FloorIndex>([0]);
  private readonly targetTopFloor: FloorIndex;
  private readonly draw: boolean;
  private readonly wantRecord: boolean;
  private decisions = 0;

  private constructor(layout: RoomLayout, rb: RoomBody, runner: PolicyRunner, crowd: Crowd, o: RoomSimOptions) {
    this.policy = o.policy ?? "naive";
    this.draw = o.draw ?? true;
    this.wantRecord = o.record ?? false;
    this.layout = layout;
    this.seed = o.seed;
    this.nPeople = crowd.people.length;
    this.rb = rb;
    this.runner = runner;
    this.crowd = crowd;
    this.monitor = new RoomMonitor(rb);
    this.detector = new FallDetector(rb.body.mujoco, rb.body.model, rb.body.data);
    this.path = new Path(layout.path);
    const map = layout.spec.map;
    this.explorer = map?.explore ? new Explorer(map) : null;
    this.pilot = this.explorer ?? new PathPilot(this.path, layout.goal, layout.climbs);
    this.targetTopFloor = layout.route.reduce((a, b) => (b > a ? b : a), 0 as FloorIndex);
    this.timeLimit = this.explorer ? Math.max(900, (map!.nx * map!.ny) / 6) : 30 + (3.5 * this.path.length) / PILOT.cruise;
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
    return { x: q[0], y: q[1], z: q[2], yaw: yawOf(q) };
  }
  get distanceToGoal(): number {
    const p = this.pose;
    const gz = slabZ(this.layout.floors, this.layout.goalFloor) + 0.355;
    return Math.hypot(this.layout.goal.x - p.x, this.layout.goal.y - p.y, gz - p.z);
  }
  get place(): FloorPlace {
    return placeOf(this.layout.floors, this.pose, this.pose.z - 0.355);
  }
  /** The floor the robot is standing on (null while on stairs or ramp). */
  get floor(): FloorIndex | null {
    return floorOfZ(this.layout.floors, this.pose.z - 0.355);
  }
  get speed(): number {
    const v = this.rb.body.data.qvel;
    return Math.hypot(v[0], v[1]);
  }

  reset() {
    this.crowd = new Crowd(this.layout, this.nPeople, this.seed);
    this.monitor = new RoomMonitor(this.rb);
    this.runner.reset();
    placeRobot(this.rb, this.layout);
    writePeople(this.rb, this.crowd);
    this.rb.body.mujoco.mj_forward(this.rb.body.model, this.rb.body.data);
    this.rb.guard.flush();
    this.pilot.reset();
    this.caution = { limit: 1, person: -1, dist: Infinity };
    this.decisions = 0;
    this.reachedUpper = false;
    this.reachedFloors.clear();
    this.reachedFloors.add(0);
    this.startRecording();
    this.detector.reset();
    this.outcome = "running";
    this.verdict = null;
    this.endedAt = null;
  }

  async step(): Promise<void> {
    if (this.outcome !== "running") return;
    const { runner, rb } = this;
    this.crowd.step(POLICY_DT);
    writePeople(rb, this.crowd);

    const curFloor = this.floor;
    this.caution = this.policy === "careful" ? carefulLimit(this.pose, this.crowd.people, curFloor) : { limit: 1, person: -1, dist: Infinity };
    this.last = this.pilot.command(this.pose, this.caution.limit);
    runner.command[0] = this.last.speed;
    runner.command[1] = 0;
    runner.command[2] = this.last.turn;
    await runner.decide();

    const t = runner.time;
    const fAfter = this.floor;
    if (fAfter !== null) {
      this.reachedFloors.add(fAfter);
      if (this.targetTopFloor > 0 && fAfter === this.targetTopFloor) this.reachedUpper = true;
    }
    this.monitor.update(t, this.crowd, fAfter);
    void this.draw;
    this.decisions++;
    if (this.decisions % 2 === 0) this.record(t);

    const st = runner.status();
    const v = this.detector.check(t, st.upright, st.height, 0);
    rb.guard.flush();
    if (v) {
      this.finish("fell", t, v);
    } else if (this.last.reached || (this.pilot.remaining <= 1.5 && this.distanceToGoal <= PILOT.arriveDist)) {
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

  dispose() {
    this.rb.guard.flush();
    this.rb.body.dispose();
  }
}
