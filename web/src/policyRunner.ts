// Phase 1, step 8d-3: the control loop that lets the policy drive the MuJoCo body.
//
// One "decision" (50 times per second) does five things:
//   1. read the body's state and build the 153 input numbers  (buildObservation)
//   2. give them to the policy, which answers with 12 numbers  (infer)
//   3. turn each answer into a motor target angle:  default + scale * answer
//   4. run 4 physics steps of 5 ms each (= 20 ms)
//   5. remember the answer, because it is part of the NEXT decision's inputs
//
// This file is the TypeScript twin of body/print_policy_inputs.py. Every number it builds must
// match that file. The numbers that describe the policy (default pose, scales, grid) are read
// from policy_spec.json, never typed twice.
import type { MainModule, MjData, MjModel } from "@mujoco/mujoco";
import { HardwareSensorModel, makeSensorConfig, type SensorConfig, type SensorPreset } from "./sensorModel.ts";

/** The parts of policy_spec.json that this file needs. */
export type PolicySpec = {
  control: { decimation: number };
  action: { size: number; joints: { name: string; default_pos_rad: number; action_scale: number }[] };
  observation: { total: number };
  ground_samples: { count: number; x_m: number[]; y_m: number[]; max_distance_m: number };
};

/** Something that turns 153 input numbers into 12 output numbers. (onnxruntime-web, in the browser.) */
export type Infer = (obs: Float32Array) => Promise<Float32Array>;

const TERRAIN_GROUP = 3; // every geom that belongs to the world (floor, later stairs) goes in group 3
const FOOT_GEOMS = ["foot_L_geom", "foot_R_geom"];
const N_JOINTS = 12;

export class PolicyRunner {
  /** Wanted speed: forward (m/s), sideways (m/s), turning (rad/s). Change it any time. */
  readonly command = [0, 0, 0];
  /** Metres to raise the robot at reset (for challenges that start on a raised platform). */
  lift = 0;
  /** Simulated sensor delay in policy steps (0..2 decisions = 0..40 ms) for sim-to-real testing. */
  sensorDelaySteps = 0;
  readonly sensorModel: HardwareSensorModel;
  lastAction = new Float32Array(N_JOINTS);
  /** World (MuJoCo) coordinates of the 105 height-scan ray hits [x, y, z, ...] and ray origins. */
  readonly scanHits: Float32Array;
  readonly scanStarts: Float32Array;
  /** Seconds of simulated time since the last reset. */
  get time(): number {
    return this.data.time as number;
  }

  private readonly defaultPos: Float64Array;
  private readonly scale: Float64Array;
  private readonly rayStart = [0, 0, 0];
  private readonly rayDown = [0, 0, -1];
  private readonly rayGroups = [0, 0, 0, 1, 0, 0]; // only look at group 3
  private readonly rayGeomId = new Int32Array(1);
  private readonly rayNormal = new Float64Array(3);
  private readonly footIds: [number, number];
  private prevFootPos = [0, 0, 0, 0]; // Lx, Ly, Rx, Ry from previous decision
  private obsQueue: Float32Array[] = [];
  private lastSlip = [false, false];
  private latestScan: number[] = [];

  private readonly mujoco: MainModule;
  private readonly model: MjModel;
  private readonly data: MjData;
  private readonly spec: PolicySpec;
  private readonly infer: Infer;

  constructor(
    mujoco: MainModule,
    model: MjModel,
    data: MjData,
    spec: PolicySpec,
    infer: Infer,
    sensorCfg: SensorConfig = makeSensorConfig("ideal"),
  ) {
    this.mujoco = mujoco;
    this.model = model;
    this.data = data;
    this.spec = spec;
    this.infer = infer;
    this.sensorModel = new HardwareSensorModel(
      sensorCfg,
      spec.ground_samples.x_m,
      spec.ground_samples.y_m,
      spec.ground_samples.max_distance_m,
    );
    const { joints } = spec.action;
    if (joints.length !== N_JOINTS || model.nu !== N_JOINTS) throw new Error("expected 12 joints and 12 motors");
    this.defaultPos = Float64Array.from(joints.map((j) => j.default_pos_rad));
    this.scale = Float64Array.from(joints.map((j) => j.action_scale));
    this.scanHits = new Float32Array(spec.ground_samples.count * 3);
    this.scanStarts = new Float32Array(spec.ground_samples.count * 3);
    this.footIds = [
      mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM.value, FOOT_GEOMS[0]),
      mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM.value, FOOT_GEOMS[1]),
    ];

    // Same check as the Python file: the 12 joints after the free joint are the 12 motors, in order.
    for (let i = 0; i < N_JOINTS; i++) {
      const jointId = model.actuator_trnid[2 * i];
      if (model.jnt_qposadr[jointId] !== 7 + i) throw new Error(`joint order does not match motor order at ${i}`);
    }
    // Label the world's geoms so the ground-sample rays see the floor but never the robot.
    for (let g = 0; g < model.ngeom; g++) if (model.geom_bodyid[g] === 0) model.geom_group[g] = TERRAIN_GROUP;
    this.reset();
  }

  /** Default pose, feet just touching the floor (z = 0), then raised by `this.lift`. Twin of reset_to_default_pose(). */
  reset() {
    const { mujoco, model, data } = this;
    mujoco.mj_resetData(model, data);
    for (let i = 0; i < N_JOINTS; i++) data.qpos[7 + i] = this.defaultPos[i];
    mujoco.mj_forward(model, data);
    data.qpos[2] -= this.lowestFootZ();
    data.qpos[2] += this.lift;
    mujoco.mj_forward(model, data);
    this.lastAction.fill(0);
    this.obsQueue = [];
    this.lastSlip = [false, false];
    this.prevFootPos = [
      data.geom_xpos[3 * this.footIds[0]],
      data.geom_xpos[3 * this.footIds[0] + 1],
      data.geom_xpos[3 * this.footIds[1]],
      data.geom_xpos[3 * this.footIds[1] + 1],
    ];
    this.applyAction(this.lastAction, false); // motors hold the default pose immediately on reset
    this.sensorModel.reset(Math.max(0.1, data.qpos[2]));
    this.groundSamples(); // populate initial scan visualization
  }

  /** Switch sensor realism mode ("ideal" | "noisy_sensors" | "hardware_est"). */
  setSensorPreset(preset: SensorPreset) {
    this.sensorModel.setPreset(preset);
  }

  /** Compute which feet are currently touching static world geoms (body 0). */
  private footContacts(): [boolean, boolean] {
    const { data, model } = this;
    const touching: [boolean, boolean] = [false, false];
    for (let i = 0; i < data.ncon; i++) {
      const c = data.contact.get(i);
      if (!c) continue;
      const a = c.geom1;
      const b = c.geom2;
      c.delete?.();
      for (let f = 0; f < 2; f++) {
        if ((a === this.footIds[f] && model.geom_bodyid[b] === 0) || (b === this.footIds[f] && model.geom_bodyid[a] === 0)) {
          touching[f] = true;
        }
      }
    }
    return touching;
  }

  /** Height of the lowest corner of either foot box (0 = touching the floor). */
  private lowestFootZ(): number {
    const { mujoco, model, data } = this;
    let lowest = Infinity;
    for (const name of FOOT_GEOMS) {
      const g = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM.value, name);
      const r = data.geom_xmat; // 9 numbers per geom, row by row
      for (const sx of [-1, 1])
        for (const sy of [-1, 1])
          for (const sz of [-1, 1]) {
            const lx = sx * model.geom_size[3 * g];
            const ly = sy * model.geom_size[3 * g + 1];
            const lz = sz * model.geom_size[3 * g + 2];
            const z = data.geom_xpos[3 * g + 2] + r[9 * g + 6] * lx + r[9 * g + 7] * ly + r[9 * g + 8] * lz;
            lowest = Math.min(lowest, z);
          }
    }
    return lowest;
  }

  /** The 153 input numbers, in the order of policy_spec.json. Twin of build_observation(). */
  buildObservation(): Float32Array {
    const { data, model, spec } = this;
    // Snapshot qpos/qvel and query contacts before reading WASM-backed views so Emscripten heap
    // growth inside data.contact.get() or mj_ray() cannot detach typed-array views mid-read.
    const contacts = this.footContacts();
    const q = Float64Array.from(data.qpos);
    const v = Float64Array.from(data.qvel);
    const geomXpos = data.geom_xpos;
    const dt = model.opt.timestep * spec.control.decimation;
    const [w, x, y, z] = [q[3], q[4], q[5], q[6]];

    // Rotation matrix R of the torso (turns torso-axes vectors into world-axes vectors).
    const r = [
      [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
      [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
      [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
    ];
    // world -> torso axes is the transpose: local[i] = sum over j of R[j][i] * world[j]
    const toTorso = (a: number, b: number, c: number): [number, number, number] => [
      r[0][0] * a + r[1][0] * b + r[2][0] * c,
      r[0][1] * a + r[1][1] * b + r[2][1] * c,
      r[0][2] * a + r[1][2] * b + r[2][2] * c,
    ];

    const imu = this.sensorModel.corruptImu([v[3], v[4], v[5]], toTorso(0, 0, -1));
    const footPosTorso: [[number, number, number], [number, number, number]] = [
      toTorso(
        geomXpos[3 * this.footIds[0]] - q[0],
        geomXpos[3 * this.footIds[0] + 1] - q[1],
        geomXpos[3 * this.footIds[0] + 2] - q[2],
      ),
      toTorso(
        geomXpos[3 * this.footIds[1]] - q[0],
        geomXpos[3 * this.footIds[1] + 1] - q[1],
        geomXpos[3 * this.footIds[1] + 2] - q[2],
      ),
    ];
    const baseVel = this.sensorModel.estimateVelocity(
      dt,
      toTorso(v[0], v[1], v[2]),
      imu.angVel,
      footPosTorso,
      contacts,
    );

    const obs = new Float32Array(spec.observation.total);
    let k = 0;
    for (const n of baseVel) obs[k++] = n; //                 base_lin_vel (oracle or kinematic+IMU estimate)
    for (const n of imu.angVel) obs[k++] = n; //              base_ang_vel (gyro, torso axes)
    for (const n of imu.grav) obs[k++] = n; //                projected_gravity (upright = 0, 0, -1)
    for (let i = 0; i < N_JOINTS; i++) obs[k++] = this.sensorModel.corruptJointPos(q[7 + i] - this.defaultPos[i]); // joint_pos
    for (let i = 0; i < N_JOINTS; i++) obs[k++] = this.sensorModel.corruptJointVel(v[6 + i]); //   joint_vel
    for (let i = 0; i < N_JOINTS; i++) obs[k++] = this.lastAction[i]; // last_action
    for (const n of this.command) obs[k++] = n; //               command
    for (const n of this.groundSamples()) obs[k++] = n; //       height_scan (105 numbers)
    if (k !== spec.observation.total) throw new Error(`built ${k} inputs, expected ${spec.observation.total}`);
    this.latestScan = Array.from(obs.subarray(k - spec.ground_samples.count, k));
    return obs;
  }

  /** Return a copy of the 105 ground distances from the most recent buildObservation() call. */
  lastScan(): number[] {
    return [...this.latestScan];
  }

  /** 105 distances (m) from the torso straight down to the ground. Twin of ground_samples(). */
  private groundSamples(): number[] {
    const { mujoco, model, data, spec } = this;
    const g = spec.ground_samples;
    const dt = model.opt.timestep * spec.control.decimation;
    const q = data.qpos;
    const [qx, qy, qz, w, x, y, z] = [q[0], q[1], q[2], q[3], q[4], q[5], q[6]];
    const yaw = Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z)); // heading only: the grid never tilts
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    const liveRays = new Float32Array(g.count);
    const visibleMask = new Uint8Array(g.count);
    let r = 0;
    for (const gx of g.x_m)
      for (const gy of g.y_m) {
        const sx = qx + c * gx - s * gy;
        const sy = qy + s * gx + c * gy;
        const sz = qz;
        const vis = this.sensorModel.isForwardVisible(gx, gy);
        visibleMask[r] = vis ? 1 : 0;
        let clamped = g.max_distance_m;
        if (vis) {
          this.rayStart[0] = sx;
          this.rayStart[1] = sy;
          this.rayStart[2] = sz;
          const dist = mujoco.mj_ray(model, data, this.rayStart, this.rayDown, this.rayGroups, true, -1, this.rayGeomId, this.rayNormal);
          clamped = dist < 0 ? g.max_distance_m : Math.min(dist, g.max_distance_m);
        }
        liveRays[r] = clamped;
        this.scanStarts[3 * r] = sx;
        this.scanStarts[3 * r + 1] = sy;
        this.scanStarts[3 * r + 2] = sz;
        r++;
      }
    const processed = this.sensorModel.processHeightScan(dt, liveRays, visibleMask);
    for (let i = 0; i < processed.length; i++) {
      this.scanHits[3 * i] = this.scanStarts[3 * i];
      this.scanHits[3 * i + 1] = this.scanStarts[3 * i + 1];
      this.scanHits[3 * i + 2] = this.scanStarts[3 * i + 2] - processed[i];
    }
    return processed;
  }

  /** target angle = default + scale * action, sent to each motor (with optional 1st-order actuator lag). */
  private applyAction(action: ArrayLike<number>, useLag = true) {
    for (let i = 0; i < N_JOINTS; i++) {
      const target = this.defaultPos[i] + this.scale[i] * action[i];
      this.data.ctrl[i] = useLag ? this.sensorModel.filterCtrl(this.data.ctrl, target, i) : target;
    }
  }

  /** One decision: look, think, move for 20 ms. */
  async decide() {
    const fresh = this.buildObservation();
    let obs = fresh;
    if (this.sensorDelaySteps > 0) {
      this.obsQueue.push(fresh);
      while (this.obsQueue.length > this.sensorDelaySteps + 1) this.obsQueue.shift();
      obs = this.obsQueue[0];
    } else if (this.obsQueue.length) {
      this.obsQueue = [];
    }
    const action = await this.infer(obs);
    this.lastAction = Float32Array.from(action);
    this.applyAction(this.lastAction);
    const lx0 = this.data.geom_xpos[3 * this.footIds[0]];
    const ly0 = this.data.geom_xpos[3 * this.footIds[0] + 1];
    const rx0 = this.data.geom_xpos[3 * this.footIds[1]];
    const ry0 = this.data.geom_xpos[3 * this.footIds[1] + 1];
    for (let i = 0; i < this.spec.control.decimation; i++) this.mujoco.mj_step(this.model, this.data);
    this.prevFootPos = [lx0, ly0, rx0, ry0];
    this.updateSlip();
  }

  private updateSlip() {
    const { data, model } = this;
    const dt = model.opt.timestep * this.spec.control.decimation;
    const touching = [false, false];
    for (let i = 0; i < data.ncon; i++) {
      const c = data.contact.get(i);
      if (!c) continue;
      const a = c.geom1;
      const b = c.geom2;
      c.delete?.();
      for (let f = 0; f < 2; f++) {
        if ((a === this.footIds[f] && model.geom_bodyid[b] === 0) || (b === this.footIds[f] && model.geom_bodyid[a] === 0)) {
          touching[f] = true;
        }
      }
    }
    for (let f = 0; f < 2; f++) {
      const dx = data.geom_xpos[3 * this.footIds[f]] - this.prevFootPos[2 * f];
      const dy = data.geom_xpos[3 * this.footIds[f] + 1] - this.prevFootPos[2 * f + 1];
      this.lastSlip[f] = touching[f] && Math.hypot(dx, dy) / dt > 0.28;
    }
  }

  /** Normalized leg actuator effort (0..1) and whether each foot is currently slipping on the ground. */
  feel() {
    const legEffort = (offset: number) => {
      let sum = 0;
      for (let i = 0; i < 6; i++) {
        const idx = offset + i;
        const limit = Math.max(1, Math.abs(this.model.actuator_forcerange[2 * idx + 1]));
        const r = Math.min(1, Math.abs(this.data.actuator_force[idx]) / limit);
        sum += r * r;
      }
      return Math.sqrt(sum / 6);
    };
    return {
      leftEffort: legEffort(0),
      rightEffort: legEffort(6),
      leftSlip: this.lastSlip[0],
      rightSlip: this.lastSlip[1],
    };
  }

  /** Distance (m) from the torso straight down to the ground. Same as the middle ground sample. */
  clearance(): number {
    const q = this.data.qpos;
    this.rayStart[0] = q[0];
    this.rayStart[1] = q[1];
    this.rayStart[2] = q[2];
    const dist = this.mujoco.mj_ray(this.model, this.data, this.rayStart, this.rayDown, this.rayGroups, true, -1, this.rayGeomId, this.rayNormal);
    return dist < 0 ? 99 : dist;
  }

  /** Torso height ABOVE THE GROUND (m) and uprightness (1 = straight up, 0 = on its side, negative = upside down). */
  status() {
    const q = this.data.qpos;
    return { height: this.clearance(), upright: 1 - 2 * (q[4] * q[4] + q[5] * q[5]) };
  }
}
