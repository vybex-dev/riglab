// Three.js mesh view for any PhysicsCore (boxes, capsules, heightfields, floor, and ghost clones).
//
// The ONE place where MuJoCo's axes are converted to three.js axes is `mjToThree` below.
//   MuJoCo : x = forward, y = left, z = up
//   three.js: x = left,    y = up,   z = forward
// So a MuJoCo point (x, y, z) becomes the three.js point (y, z, x).
import * as THREE from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import type { PhysicsCore } from "./physicsCore.ts";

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

export class PhysicsMeshView {
  /** Add this to your scene. */
  readonly root = new THREE.Group();
  private readonly core: PhysicsCore;
  private readonly meshes: { geomId: number; mesh: THREE.Mesh }[] = [];

  constructor(core: PhysicsCore) {
    this.core = core;
    this.root.matrixAutoUpdate = false;
    this.root.matrix.copy(mjToThree);
    this.root.add(new THREE.AxesHelper(0.5)); // red = MuJoCo x (forward), green = y (left), blue = z (up)
    this.buildMeshes();
    this.sync();
  }

  /** Free the Three.js meshes and remove from parent. */
  dispose() {
    this.root.removeFromParent();
    this.root.traverse((o) => {
      const m = o as THREE.Mesh;
      m.geometry?.dispose();
    });
  }

  /** Copy every geom's position and rotation from MuJoCo onto its mesh. */
  sync() {
    const { geom_xpos: p, geom_xmat: r } = this.core.data;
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

  /** Create a translucent ghost clone of the robot meshes driven by its own lightweight MjData. */
  createGhost() {
    const { mujoco, model } = this.core;
    const group = new THREE.Group();
    const ghostData = new mujoco.MjData(model);
    const ghostMat = new THREE.MeshStandardMaterial({
      color: 0x2f6fe4,
      transparent: true,
      opacity: 0.32,
      roughness: 0.4,
      depthWrite: false,
    });
    const items: { geomId: number; mesh: THREE.Mesh }[] = [];
    for (const { geomId, mesh } of this.meshes) {
      if (model.geom_bodyid[geomId] === 0) continue;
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
        mujoco.mj_kinematics(model, ghostData);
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

  private buildMeshes() {
    const { mujoco, model } = this.core;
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
}
