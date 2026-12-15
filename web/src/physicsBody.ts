// Phase 1, step 6b: draw the MuJoCo body (boxes and capsules) with three.js.
//
// The ONE place where MuJoCo's axes are converted to three.js axes is `mjToThree` below.
//   MuJoCo : x = forward, y = left, z = up
//   three.js: x = left,    y = up,   z = forward
// So a MuJoCo point (x, y, z) becomes the three.js point (y, z, x).
import * as THREE from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import loadMujoco from "@mujoco/mujoco";
import type { MainModule, MjData, MjModel } from "@mujoco/mujoco";
import mujocoWasmUrl from "@mujoco/mujoco/mujoco.wasm?url";
import { loadBinary } from "./boot.ts";

// MuJoCo geom type numbers (mjtGeom): the only ones our body uses.
const PLANE = 0;
const HFIELD = 1;
const CAPSULE = 3;
const BOX = 6;

// Everything we draw lives inside this group, and the group applies the axis conversion.
// Children can then use plain MuJoCo positions and rotations, with no per-object maths.
export const mjToThree = new THREE.Matrix4().set(
  0,
  1,
  0,
  0, // three x = MuJoCo y
  0,
  0,
  1,
  0, // three y = MuJoCo z
  1,
  0,
  0,
  0, // three z = MuJoCo x
  0,
  0,
  0,
  1,
);

/** Colours of the floor and its grid. A page may change them before it builds a body. */
export const stageTheme = {
  floor: 0x2b3f55,
  gridMajor: 0x5b7a99,
  gridMinor: 0x3d5670,
};

// Loading MuJoCo's .wasm takes ~100 ms and ~30 MB. Load it ONCE and share it, otherwise a page that
// builds many bodies (the auto agent builds hundreds) runs out of memory.
let mujocoModule: Promise<MainModule> | null = null;
let mujocoWasm: Promise<Uint8Array> | null = null;
const getMujoco = () =>
  (mujocoModule ??= (async () =>
    loadMujoco({
      wasmBinary: await (mujocoWasm ??= loadBinary("mujoco", mujocoWasmUrl)),
    }))());
/** Throw the shared MuJoCo away. The next body loads a fresh one. Used after a wasm crash. */
export function resetMujocoModule() {
  mujocoModule = null;
}

export class PhysicsBody {
  readonly mujoco: MainModule;
  readonly model: MjModel;
  readonly data: MjData;
  /** Add this to your scene. */
  readonly root = new THREE.Group();
  private readonly meshes: { geomId: number; mesh: THREE.Mesh }[] = [];
  private readonly baseMass: Float64Array;
  private readonly baseInertia: Float64Array;
  private readonly baseForceRange: Float64Array;
  private leftover = 0; // real time not yet simulated

  private constructor(mujoco: MainModule, model: MjModel, data: MjData) {
    this.mujoco = mujoco;
    this.model = model;
    this.data = data;
    this.baseMass = Float64Array.from(model.body_mass);
    this.baseInertia = Float64Array.from(model.body_inertia);
    this.baseForceRange = Float64Array.from(model.actuator_forcerange);
    this.root.matrixAutoUpdate = false;
    this.root.matrix.copy(mjToThree);
    this.root.add(new THREE.AxesHelper(0.5)); // red = MuJoCo x (forward), green = y (left), blue = z (up)
    this.buildMeshes();
    this.reset(); // computes every geom's position once (mj_forward), then draws it
  }

  static async load(xmlUrl: string): Promise<PhysicsBody> {
    const xml = await (await fetch(xmlUrl)).text();
    return PhysicsBody.fromXml(xml);
  }

  /** Build from body-file text. `prepare` runs after compiling and before anything is drawn
   *  (used to fill a height-field and set the grip, see terrain.ts). */
  static async fromXml(
    xml: string,
    prepare?: (mujoco: MainModule, model: MjModel) => void,
  ): Promise<PhysicsBody> {
    const mujoco = await getMujoco();
    const model = mujoco.MjModel.from_xml_string(xml);
    prepare?.(mujoco, model);
    return new PhysicsBody(mujoco, model, new mujoco.MjData(model));
  }

  /** Free the MuJoCo memory and remove the drawing. Call before replacing this body with a new one. */
  dispose() {
    this.root.removeFromParent();
    this.root.traverse((o) => {
      const m = o as THREE.Mesh;
      m.geometry?.dispose();
    });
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
    this.syncMeshes();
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

  /** Pose mode: set a joint angle directly (no physics step), then recompute and redraw. */
  setJoint(adr: number, angle: number) {
    this.data.qpos[adr] = angle;
    this.mujoco.mj_forward(this.model, this.data);
    this.syncMeshes();
  }

  /** Id of a body by name, e.g. "shin_L". */
  bodyId(name: string): number {
    return this.mujoco.mj_name2id(
      this.model,
      this.mujoco.mjtObj.mjOBJ_BODY.value,
      name,
    );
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

  /** Create a translucent ghost clone of the robot meshes driven by its own lightweight MjData. */
  createGhost() {
    const group = new THREE.Group();
    const ghostData = new this.mujoco.MjData(this.model);
    const ghostMat = new THREE.MeshStandardMaterial({
      color: 0x2f6fe4,
      transparent: true,
      opacity: 0.32,
      roughness: 0.4,
      depthWrite: false,
    });
    const items: { geomId: number; mesh: THREE.Mesh }[] = [];
    for (const { geomId, mesh } of this.meshes) {
      if (this.model.geom_bodyid[geomId] === 0) continue;
      const clone = new THREE.Mesh(mesh.geometry, ghostMat);
      clone.matrixAutoUpdate = false;
      group.add(clone);
      items.push({ geomId, mesh: clone });
    }
    this.root.add(group);
    return {
      group,
      setPose: (q: ArrayLike<number>) => {
        ghostData.qpos.set(q);
        this.mujoco.mj_kinematics(this.model, ghostData);
        const { geom_xpos: p, geom_xmat: r } = ghostData;
        for (const { geomId: g, mesh } of items) {
          mesh.matrix.set(
            r[9 * g + 0],
            r[9 * g + 1],
            r[9 * g + 2],
            p[3 * g + 0],
            r[9 * g + 3],
            r[9 * g + 4],
            r[9 * g + 5],
            p[3 * g + 1],
            r[9 * g + 6],
            r[9 * g + 7],
            r[9 * g + 8],
            p[3 * g + 2],
            0,
            0,
            0,
            1,
          );
          mesh.matrixWorldNeedsUpdate = true;
        }
      },
      dispose: () => {
        group.removeFromParent();
        ghostMat.dispose();
        ghostData.delete();
      },
    };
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

  private buildMeshes() {
    const { mujoco, model } = this;
    const headGeomId = mujoco.mj_name2id(
      model,
      mujoco.mjtObj.mjOBJ_GEOM.value,
      "head_geom",
    );
    const tmpColor = new THREE.Color();

    for (let g = 0; g < model.ngeom; g++) {
      const type = model.geom_type[g];
      const isRobot = model.geom_bodyid[g] > 0;
      const size = [
        model.geom_size[3 * g],
        model.geom_size[3 * g + 1],
        model.geom_size[3 * g + 2],
      ];
      const rgba = [0, 1, 2, 3].map((i) => model.geom_rgba[4 * g + i]);
      // A slippery patch is the only blue ground (stone has r > b). Draw it glossy: the lower the grip, the shinier.
      const wet = !isRobot && rgba[2] > rgba[0] + 0.15;
      const grip = model.geom_friction[3 * g];
      const material = new THREE.MeshStandardMaterial({
        color: new THREE.Color(rgba[0], rgba[1], rgba[2]),
        transparent: rgba[3] < 1,
        opacity: rgba[3],
        roughness: isRobot ? 0.45 : wet ? 0.1 + 0.35 * Math.min(1, grip) : 0.82,
        metalness: isRobot ? 0.14 : wet ? 0.12 : 0.02,
      });

      if (type === PLANE) {
        // The floor: a big flat square with a grid. (MuJoCo's plane is infinite; we draw 60 m.)
        const floor = new THREE.Mesh(
          new THREE.PlaneGeometry(60, 60),
          new THREE.MeshStandardMaterial({ color: stageTheme.floor }),
        );
        const grid = new THREE.GridHelper(
          60,
          120,
          stageTheme.gridMajor,
          stageTheme.gridMinor,
        );
        grid.rotateX(Math.PI / 2); // GridHelper lies flat in three.js axes; ours must lie flat in MuJoCo axes
        const floorZ = model.geom_pos[3 * g + 2]; // challenges with bumps lower the floor
        floor.position.z = floorZ;
        grid.position.z = floorZ + 0.001;
        this.root.add(floor, grid);
        continue;
      }

      if (type === HFIELD) {
        // A grid of heights, coloured by elevation so hills, valleys and bumps read clearly.
        const id = model.geom_dataid[g];
        const nrow = model.hfield_nrow[id];
        const ncol = model.hfield_ncol[id];
        const [rx, ry, elevation] = [
          model.hfield_size[4 * id],
          model.hfield_size[4 * id + 1],
          model.hfield_size[4 * id + 2],
        ];
        const adr = model.hfield_adr[id];
        const baseZ = model.geom_pos[3 * g + 2];
        const positions = new Float32Array(nrow * ncol * 3);
        const colors = new Float32Array(nrow * ncol * 3);
        for (let r = 0; r < nrow; r++)
          for (let c = 0; c < ncol; c++) {
            const k = 3 * (r * ncol + c);
            const hNorm = model.hfield_data[adr + r * ncol + c];
            const zLocal = hNorm * elevation;
            const zWorld = baseZ + zLocal;
            positions[k] = -rx + (2 * rx * c) / (ncol - 1);
            positions[k + 1] = -ry + (2 * ry * r) / (nrow - 1);
            positions[k + 2] = zLocal;
            // One hue (the geom's own colour). Height only changes lightness, so bumps and hills still
            // read but the ground never turns into a rainbow. Wet patches stay flat so they look like water.
            const t = Math.min(
              1,
              Math.max(0, 0.45 * hNorm + (0.55 * Math.max(0, zWorld)) / 1.2),
            );
            tmpColor
              .setRGB(rgba[0], rgba[1], rgba[2])
              .multiplyScalar(wet ? 1 : 0.86 + 0.24 * t);
            colors[k] = tmpColor.r;
            colors[k + 1] = tmpColor.g;
            colors[k + 2] = tmpColor.b;
          }
        const index: number[] = [];
        for (let r = 0; r < nrow - 1; r++)
          for (let c = 0; c < ncol - 1; c++) {
            const a = r * ncol + c;
            index.push(a, a + 1, a + ncol, a + 1, a + ncol + 1, a + ncol);
          }
        const hg = new THREE.BufferGeometry();
        hg.setAttribute("position", new THREE.BufferAttribute(positions, 3));
        hg.setAttribute("color", new THREE.BufferAttribute(colors, 3));
        hg.setIndex(index);
        hg.computeVertexNormals();
        const hm = new THREE.Mesh(
          hg,
          new THREE.MeshStandardMaterial({
            vertexColors: true,
            flatShading: !wet,
            roughness: material.roughness,
            metalness: material.metalness,
            side: THREE.DoubleSide,
          }),
        );
        hm.matrixAutoUpdate = false;
        this.root.add(hm);
        this.meshes.push({ geomId: g, mesh: hm });
        continue;
      }

      let geometry: THREE.BufferGeometry;
      if (type === BOX) {
        if (isRobot) {
          const radius = Math.min(size[0], size[1], size[2]) * 0.35;
          geometry = new RoundedBoxGeometry(
            2 * size[0],
            2 * size[1],
            2 * size[2],
            3,
            radius,
          );
        } else {
          geometry = new THREE.BoxGeometry(
            2 * size[0],
            2 * size[1],
            2 * size[2],
          ); // MuJoCo sizes are half-widths
        }
      } else if (type === CAPSULE) {
        // MuJoCo capsules lie along their local z. three.js capsules lie along y, so turn it.
        geometry = new THREE.CapsuleGeometry(
          size[0],
          2 * size[1],
          8,
          16,
        ).rotateX(Math.PI / 2);
      } else {
        console.warn(`geom ${g}: type ${type} is not drawn yet`);
        continue;
      }
      // A wet stair step or ledge is a tall box: only its top face is water. The sides stay stone, otherwise
      // a step inside a wet zone looks like a big dark-blue wall. (BoxGeometry face order: +x -x +y -y +z -z.)
      let meshMaterial: THREE.Material | THREE.Material[] = material;
      if (type === BOX && wet) {
        const side = new THREE.MeshStandardMaterial({
          color: new THREE.Color(0.73, 0.69, 0.62),
          roughness: 0.82,
          metalness: 0.02,
        });
        meshMaterial = [side, side, side, side, material, side];
      }
      const mesh = new THREE.Mesh(geometry, meshMaterial);
      if (g === headGeomId) {
        const visor = new THREE.Mesh(
          new RoundedBoxGeometry(
            0.05,
            size[1] * 1.35,
            size[2] * 0.62,
            2,
            0.015,
          ),
          new THREE.MeshStandardMaterial({
            color: 0x0b1117,
            roughness: 0.16,
            metalness: 0.65,
          }),
        );
        visor.position.set(size[0] - 0.01, 0, size[2] * 0.1);
        mesh.add(visor);
      }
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
        r[9 * g + 0],
        r[9 * g + 1],
        r[9 * g + 2],
        p[3 * g + 0],
        r[9 * g + 3],
        r[9 * g + 4],
        r[9 * g + 5],
        p[3 * g + 1],
        r[9 * g + 6],
        r[9 * g + 7],
        r[9 * g + 8],
        p[3 * g + 2],
        0,
        0,
        0,
        1,
      );
      mesh.matrixWorldNeedsUpdate = true;
    }
  }
}
