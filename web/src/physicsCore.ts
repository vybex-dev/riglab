// Pure headless MuJoCo physics wrapper (no Three.js, no Vite ?url imports, no DOM).
// Browser pages use PhysicsBody (physicsBody.ts), which layers Three.js rendering and byte-counted
// WASM loading on top of PhysicsCore. Headless Node tools (room_check, room_batch) use PhysicsCore directly.
import loadMujoco from "@mujoco/mujoco";
import type { MainModule, MjData, MjModel } from "@mujoco/mujoco";

export type MujocoWasmLoader = () => Promise<Uint8Array | ArrayBuffer | undefined>;

let wasmLoader: MujocoWasmLoader | null = null;
let mujocoModule: Promise<MainModule> | null = null;

/** Register a custom WASM byte loader (used in the browser for boot progress tracking). */
export function setMujocoWasmLoader(loader: MujocoWasmLoader) {
  wasmLoader = loader;
}

/** Load MuJoCo WASM once and share it across bodies. */
export function getMujoco(): Promise<MainModule> {
  return (mujocoModule ??= (async () => {
    const wasmBinary = wasmLoader ? await wasmLoader() : undefined;
    return wasmBinary ? loadMujoco({ wasmBinary }) : loadMujoco();
  })());
}

/** Throw the shared MuJoCo away. The next body loads a fresh one. Used after a wasm crash. */
export function resetMujocoModule() {
  mujocoModule = null;
}

export class PhysicsCore {
  readonly mujoco: MainModule;
  readonly model: MjModel;
  readonly data: MjData;
  private readonly baseMass: Float64Array;
  private readonly baseInertia: Float64Array;
  private readonly baseForceRange: Float64Array;
  private leftover = 0; // real time not yet simulated

  protected constructor(mujoco: MainModule, model: MjModel, data: MjData) {
    this.mujoco = mujoco;
    this.model = model;
    this.data = data;
    this.baseMass = Float64Array.from(model.body_mass);
    this.baseInertia = Float64Array.from(model.body_inertia);
    this.baseForceRange = Float64Array.from(model.actuator_forcerange);
    this.reset();
  }

  /** Compile XML into MuJoCo model and data without wrapping in a class instance. */
  static async compile(
    xml: string,
    prepare?: (mujoco: MainModule, model: MjModel) => void,
  ): Promise<{ mujoco: MainModule; model: MjModel; data: MjData }> {
    const mujoco = await getMujoco();
    const model = mujoco.MjModel.from_xml_string(xml);
    prepare?.(mujoco, model);
    return { mujoco, model, data: new mujoco.MjData(model) };
  }

  /** Build from body-file text. `prepare` runs after compiling and before reset. */
  static async fromXml(
    xml: string,
    prepare?: (mujoco: MainModule, model: MjModel) => void,
  ): Promise<PhysicsCore> {
    const { mujoco, model, data } = await PhysicsCore.compile(xml, prepare);
    return new PhysicsCore(mujoco, model, data);
  }

  /** Free the MuJoCo memory. Call before replacing this body with a new one. */
  dispose() {
    this.data.delete();
    this.model.delete();
  }

  /** Put every joint back to the pose drawn in the file, motors told "angle 0".
   *  `lift` raises the whole robot by that many metres (used by pose mode, so the legs hang free). */
  reset(lift = 0) {
    this.mujoco.mj_resetData(this.model, this.data);
    this.data.qpos[2] += lift;
    this.mujoco.mj_forward(this.model, this.data);
    this.leftover = 0;
  }

  /** The 12 leg joints, in motor order, with their limits (radians). */
  joints() {
    const out: { name: string; lo: number; hi: number; adr: number }[] = [];
    for (let a = 0; a < this.model.nu; a++) {
      const j = this.model.actuator_trnid[2 * a];
      out.push({
        name: this.mujoco.mj_id2name(
          this.model,
          this.mujoco.mjtObj.mjOBJ_JOINT.value,
          j,
        ),
        lo: this.model.jnt_range[2 * j],
        hi: this.model.jnt_range[2 * j + 1],
        adr: this.model.jnt_qposadr[j],
      });
    }
    return out;
  }

  /** Pose mode: set a joint angle directly (no physics step), then recompute. */
  setJoint(adr: number, angle: number) {
    this.data.qpos[adr] = angle;
    this.mujoco.mj_forward(this.model, this.data);
  }

  /** Id of a body by name, e.g. "shin_L". */
  bodyId(name: string): number {
    return this.mujoco.mj_name2id(
      this.model,
      this.mujoco.mjtObj.mjOBJ_BODY.value,
      name,
    );
  }

  /** Run physics for `seconds` of real time (in fixed steps). */
  advance(seconds: number) {
    const dt = this.model.opt.timestep;
    this.leftover = Math.min(this.leftover + seconds, 0.1); // never try to catch up more than 0.1 s
    while (this.leftover >= dt) {
      this.mujoco.mj_step(this.model, this.data);
      this.leftover -= dt;
    }
  }

  /** Scale robot body mass/inertia and motor peak torque for sim-to-real robustness tests. */
  setSimParams(massScale: number, motorScale: number) {
    for (let b = 1; b < this.model.nbody; b++) {
      this.model.body_mass[b] = this.baseMass[b] * massScale;
      for (let k = 0; k < 3; k++)
        this.model.body_inertia[3 * b + k] =
          this.baseInertia[3 * b + k] * massScale;
    }
    for (let a = 0; a < this.model.nu; a++) {
      this.model.actuator_forcerange[2 * a] =
        this.baseForceRange[2 * a] * motorScale;
      this.model.actuator_forcerange[2 * a + 1] =
        this.baseForceRange[2 * a + 1] * motorScale;
    }
    this.mujoco.mj_setConst(this.model, this.data);
  }

  /** Torso height (m) and how upright it is (1 = straight up), for the on-screen readout. */
  stats() {
    const q = this.data.qpos;
    return {
      time: this.data.time as number,
      height: q[2] as number,
      upright: 1 - 2 * (q[4] * q[4] + q[5] * q[5]),
    };
  }
}
