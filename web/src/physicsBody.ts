// Phase 1, step 6b: draw the MuJoCo body (boxes and capsules) with three.js.
//
// The ONE place where MuJoCo's axes are converted to three.js axes is `mjToThree` below.
//   MuJoCo : x = forward, y = left, z = up
//   three.js: x = left,    y = up,   z = forward
// So a MuJoCo point (x, y, z) becomes the three.js point (y, z, x).
import * as THREE from "three";
import loadMujoco from "@mujoco/mujoco";
import type { MainModule, MjData, MjModel } from "@mujoco/mujoco";

// MuJoCo geom type numbers (mjtGeom): the only ones our body uses.
const PLANE = 0;
const CAPSULE = 3;
const BOX = 6;

// Everything we draw lives inside this group, and the group applies the axis conversion.
// Children can then use plain MuJoCo positions and rotations, with no per-object maths.
export const mjToThree = new THREE.Matrix4().set(
  0, 1, 0, 0, // three x = MuJoCo y
  0, 0, 1, 0, // three y = MuJoCo z
  1, 0, 0, 0, // three z = MuJoCo x
  0, 0, 0, 1,
);

export class PhysicsBody {
  readonly mujoco: MainModule;
  readonly model: MjModel;
  readonly data: MjData;
  /** Add this to your scene. */
  readonly root = new THREE.Group();
  private readonly meshes: { geomId: number; mesh: THREE.Mesh }[] = [];
  private leftover = 0; // real time not yet simulated

  private constructor(mujoco: MainModule, model: MjModel, data: MjData) {
    this.mujoco = mujoco;
    this.model = model;
    this.data = data;
    this.root.matrixAutoUpdate = false;
    this.root.matrix.copy(mjToThree);
    this.root.add(new THREE.AxesHelper(0.5)); // red = MuJoCo x (forward), green = y (left), blue = z (up)
    this.buildMeshes();
    this.reset(); // computes every geom's position once (mj_forward), then draws it
  }

  static async load(xmlUrl: string): Promise<PhysicsBody> {
    const mujoco = await loadMujoco();
    const xml = await (await fetch(xmlUrl)).text();
    const model = mujoco.MjModel.from_xml_string(xml);
    return new PhysicsBody(mujoco, model, new mujoco.MjData(model));
  }

  /** Put every joint back to the pose drawn in the file, motors told "angle 0".
   *  `lift` raises the whole robot by that many metres (used by pose mode, so the legs hang free). */
  reset(lift = 0) {
    this.mujoco.mj_resetData(this.model, this.data);
    this.data.qpos[2] += lift;
    this.mujoco.mj_forward(this.model, this.data);
    this.leftover = 0;
    this.syncMeshes();
  }

  /** The 12 leg joints, in motor order, with their limits (radians). */
  joints() {
    const out: { name: string; lo: number; hi: number; adr: number }[] = [];
    for (let a = 0; a < this.model.nu; a++) {
      const j = this.model.actuator_trnid[2 * a];
      out.push({
        name: this.mujoco.mj_id2name(this.model, this.mujoco.mjtObj.mjOBJ_JOINT.value, j),
        lo: this.model.jnt_range[2 * j],
        hi: this.model.jnt_range[2 * j + 1],
        adr: this.model.jnt_qposadr[j],
      });
    }
    return out;
  }

  /** Pose mode: set a joint angle directly (no physics step), then recompute and redraw. */
  setJoint(adr: number, angle: number) {
    this.data.qpos[adr] = angle;
    this.mujoco.mj_forward(this.model, this.data);
    this.syncMeshes();
  }

  /** Id of a body by name, e.g. "shin_L". */
  bodyId(name: string): number {
    return this.mujoco.mj_name2id(this.model, this.mujoco.mjtObj.mjOBJ_BODY.value, name);
  }

  /** Run physics for `seconds` of real time (in fixed steps), then redraw. */
  advance(seconds: number) {
    const dt = this.model.opt.timestep;
    this.leftover = Math.min(this.leftover + seconds, 0.1); // never try to catch up more than 0.1 s
    while (this.leftover >= dt) {
      this.mujoco.mj_step(this.model, this.data);
      this.leftover -= dt;
    }
    this.syncMeshes();
  }

  /** Redraw after some other code (the policy loop) stepped the physics itself. */
  redraw() {
    this.syncMeshes();
  }

  /** Torso height (m) and how upright it is (1 = straight up), for the on-screen readout. */
  stats() {
    const q = this.data.qpos;
    return { time: this.data.time as number, height: q[2] as number, upright: 1 - 2 * (q[4] * q[4] + q[5] * q[5]) };
  }

  private buildMeshes() {
    const { model } = this;
    for (let g = 0; g < model.ngeom; g++) {
      const type = model.geom_type[g];
      const size = [model.geom_size[3 * g], model.geom_size[3 * g + 1], model.geom_size[3 * g + 2]];
      const rgba = [0, 1, 2, 3].map((i) => model.geom_rgba[4 * g + i]);
      const material = new THREE.MeshStandardMaterial({
        color: new THREE.Color(rgba[0], rgba[1], rgba[2]),
        transparent: rgba[3] < 1,
        opacity: rgba[3],
      });

      if (type === PLANE) {
        // The floor: a big flat square with a grid. (MuJoCo's plane is infinite; we draw 60 m.)
        const floor = new THREE.Mesh(new THREE.PlaneGeometry(60, 60), new THREE.MeshStandardMaterial({ color: 0x2b3f55 }));
        const grid = new THREE.GridHelper(60, 120, 0x5b7a99, 0x3d5670);
        grid.rotateX(Math.PI / 2); // GridHelper lies flat in three.js axes; ours must lie flat in MuJoCo axes
        grid.position.z = 0.001;
        this.root.add(floor, grid);
        continue;
      }

      let geometry: THREE.BufferGeometry;
      if (type === BOX) {
        geometry = new THREE.BoxGeometry(2 * size[0], 2 * size[1], 2 * size[2]); // MuJoCo sizes are half-widths
      } else if (type === CAPSULE) {
        // MuJoCo capsules lie along their local z. three.js capsules lie along y, so turn it.
        geometry = new THREE.CapsuleGeometry(size[0], 2 * size[1], 8, 16).rotateX(Math.PI / 2);
      } else {
        console.warn(`geom ${g}: type ${type} is not drawn yet`);
        continue;
      }
      const mesh = new THREE.Mesh(geometry, material);
      mesh.matrixAutoUpdate = false; // we set its matrix straight from MuJoCo every frame
      this.root.add(mesh);
      this.meshes.push({ geomId: g, mesh });
    }
  }

  /** Copy every geom's position and rotation from MuJoCo onto its mesh. */
  private syncMeshes() {
    const { geom_xpos: p, geom_xmat: r } = this.data;
    for (const { geomId: g, mesh } of this.meshes) {
      mesh.matrix.set(
        r[9 * g + 0], r[9 * g + 1], r[9 * g + 2], p[3 * g + 0],
        r[9 * g + 3], r[9 * g + 4], r[9 * g + 5], p[3 * g + 1],
        r[9 * g + 6], r[9 * g + 7], r[9 * g + 8], p[3 * g + 2],
        0, 0, 0, 1,
      );
      mesh.matrixWorldNeedsUpdate = true;
    }
  }
}
