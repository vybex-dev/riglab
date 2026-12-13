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
import { PILOT, PathPilot, type Command } from "./roomPilot.ts";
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
};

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

  private constructor(layout: RoomLayout, rb: RoomBody, runner: PolicyRunner, crowd: Crowd, seed: number) {
    this.layout = layout;
    this.seed = seed;
    this.nPeople = crowd.people.length;
    this.rb = rb;
    this.runner = runner;
    this.crowd = crowd;
    this.monitor = new RoomMonitor(rb);
    this.detector = new FallDetector(rb.body.mujoco, rb.body.model, rb.body.data);
    this.path = new Path(layout.path);
    this.pilot = new PathPilot(this.path, layout.goal);
    this.timeLimit = 20 + (3 * this.path.length) / PILOT.cruise;
  }

  static async create(o: RoomSimOptions): Promise<RoomSim> {
    const crowd = new Crowd(o.layout, o.nPeople, o.seed);
    const rb = await buildRoomBody(o.baseXml, o.layout, crowd.people.length);
    const runner = new PolicyRunner(rb.body.mujoco, rb.body.model, rb.body.data, o.spec, o.infer);
    const sim = new RoomSim(o.layout, rb, runner, crowd, o.seed);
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
    this.pilot.reset();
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

    this.last = this.pilot.command(this.pose);
    runner.command[0] = this.last.speed;
    runner.command[1] = 0;
    runner.command[2] = this.last.turn;
    await runner.decide();

    const t = runner.time;
    this.monitor.update(t, this.crowd);
    rb.body.redraw();

    const st = runner.status();
    // The "stuck" rule of FallDetector measures progress along x only, which is meaningless in a room,
    // so it is switched off by passing speed 0. A run that makes no progress ends as a timeout instead.
    const v = this.detector.check(t, st.upright, st.height, 0);
    if (v) {
      this.finish("fell", t, v);
    } else if (this.last.reached || this.distanceToGoal <= PILOT.arriveDist) {
      this.finish("arrived", t);
    } else if (t >= this.timeLimit) {
      this.finish("timeout", t);
    }
  }

  private finish(outcome: Outcome, t: number, verdict: Verdict | null = null) {
    this.outcome = outcome;
    this.verdict = verdict;
    this.endedAt = t;
    this.monitor.finish(t);
  }

  /** Free the MuJoCo memory. */
  dispose() {
    this.rb.body.dispose();
  }
}

