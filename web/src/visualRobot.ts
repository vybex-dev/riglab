// Phase 1, step 6c: make the cartoon robot (RobotExpressive.glb) follow the physics body.
//
// Idea: the physics body was built from the cartoon's own rest pose, so at rest every physics
// body sits exactly on top of its cartoon bone. When a physics body moves, we work out
// "how far did it move from rest?" and apply that same move to the matching cartoon bone.
//
// Only 7 bones need driving. Everything else hangs off them and follows by itself:
//   Body (torso)       -> torso, head, arms, hands (they are all fixed to the torso in physics)
//   UpperLeg.L/R       -> thigh      (its mesh is a child, so it follows)
//   LowerLeg.L/R       -> shin       (same)
//   Foot.L/R           -> foot       (in the cartoon the foot hangs off the root, not the shin)
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { mjToThree, type PhysicsBody } from "./physicsBody.ts";

// From body/measurements.json ("scale_to_1p2m"): the cartoon is 4.46 units tall, we want 1.2 m.
const SCALE = 0.26898;

// [cartoon bone, physics body that drives it]. Parents come before children (order matters).
const DRIVEN: [string, string][] = [
  ["Body", "torso"],
  ["UpperLeg.L", "thigh_L"],
  ["UpperLeg.R", "thigh_R"],
  ["LowerLeg.L", "shin_L"],
  ["LowerLeg.R", "shin_R"],
  ["Foot.L", "foot_L"],
  ["Foot.R", "foot_R"],
];

// Cartoon pieces we use to check that everything stays glued to its physics body.
// [cartoon piece, physics body it is fixed to]. (Head and arms have no joints: they ride on the torso.)
const ATTACHED: [string, string][] = [
  ["Torso", "torso"],
  ["Head", "head"],
  ["Arm.L", "upper_arm_L"],
  ["Arm.R", "upper_arm_R"],
  ["Leg.L", "thigh_L"],
  ["Leg.R", "thigh_R"],
  ["LowerLeg.L", "shin_L"],
  ["LowerLeg.R", "shin_R"],
  ["Foot.L", "foot_L"],
  ["Foot.R", "foot_R"],
];

type Attached = {
  piece: string;
  node: THREE.Object3D;
  bodyId: number;
  restInvMj: THREE.Matrix4;
  localAtRest: THREE.Vector3; // where the piece's origin sits, measured from its physics body
};

type Driven = {
  bone: string;
  node: THREE.Object3D;
  bodyId: number;
  restWorld: THREE.Matrix4; // the bone's world transform at rest
  restInvMj: THREE.Matrix4; // inverse of the physics body's world transform at rest (MuJoCo axes)
};

const mjToThreeInv = mjToThree.clone().invert();

export class VisualRobot {
  /** Add this to your scene. */
  readonly root: THREE.Object3D;
  private readonly driven: Driven[] = [];
  private readonly attached: Attached[] = [];
  /** At rest, how far (metres) the worst leg bone is from its physics body. Should be about 0.0001. */
  readonly restMismatch: number;
  private readonly physics: PhysicsBody;
  // scratch matrices, reused every frame
  private readonly now = new THREE.Matrix4();
  private readonly move = new THREE.Matrix4();
  private readonly world = new THREE.Matrix4();

  private constructor(root: THREE.Object3D, physics: PhysicsBody) {
    this.root = root;
    this.physics = physics;
    root.scale.setScalar(SCALE);
    root.updateMatrixWorld(true);

    // measure_model.py slid the model up so its lowest point sits on the floor (y = 0) before
    // building the physics body. Do the same here: find the lowest vertex of the rigid meshes
    // (the skinned hands are left out, as there) and lift the cartoon by that amount.
    const box = new THREE.Box3();
    root.traverse((o) => {
      const m = o as THREE.SkinnedMesh;
      if (m.isMesh && !m.isSkinnedMesh) box.expandByObject(m, true);
    });
    root.position.y = -box.min.y;
    root.updateMatrixWorld(true);

    // three.js removes dots from node names ("UpperLeg.L" becomes "UpperLegL").
    const bones = new Map<string, THREE.Object3D>();
    root.traverse((o) => {
      if ((o as THREE.Bone).isBone) bones.set(o.name, o);
    });

    // Call this right after loading, while the physics body is still at rest.
    physics.mujoco.mj_forward(physics.model, physics.data);
    for (const [bone, body] of DRIVEN) {
      const node = bones.get(THREE.PropertyBinding.sanitizeNodeName(bone));
      if (!node) throw new Error(`cartoon bone "${bone}" not found`);
      const bodyId = physics.bodyId(body);
      if (bodyId < 0) throw new Error(`physics body "${body}" not found`);
      node.matrixAutoUpdate = false; // we set its matrix ourselves every frame
      this.driven.push({
        bone,
        node,
        bodyId,
        restWorld: node.matrixWorld.clone(),
        restInvMj: this.bodyMatrixMj(bodyId, new THREE.Matrix4()).invert(),
      });
    }

    // Check 1: at rest, every LEG bone must sit exactly on its physics body. (The torso is
    // left out: its physics origin is deliberately halfway between the hips.)
    let worst = 0;
    const tmp = new THREE.Vector3();
    const tmp2 = new THREE.Vector3();
    for (const d of this.driven.filter((x) => x.bone !== "Body")) {
      tmp.setFromMatrixPosition(this.bodyMatrixMj(d.bodyId, this.now)).applyMatrix4(mjToThree);
      tmp2.setFromMatrixPosition(d.restWorld);
      worst = Math.max(worst, tmp.distanceTo(tmp2));
    }
    this.restMismatch = worst;

    // Check 2 (set up): remember where each cartoon piece sits relative to its physics body.
    // Meshes with the same name as a bone get "_1" added by three.js, so match on the start.
    for (const [piece, body] of ATTACHED) {
      const prefix = THREE.PropertyBinding.sanitizeNodeName(piece);
      let node: THREE.Object3D | undefined;
      root.traverse((o) => {
        if (!node && !(o as THREE.Bone).isBone && o.name.startsWith(prefix)) node = o;
      });
      if (!node) throw new Error(`cartoon piece "${piece}" not found`);
      const bodyId = physics.bodyId(body);
      const restInvMj = this.bodyMatrixMj(bodyId, new THREE.Matrix4()).invert();
      const a: Attached = { piece, node, bodyId, restInvMj, localAtRest: new THREE.Vector3() };
      this.attached.push(a);
      this.localPosition(a, a.localAtRest);
    }
  }

  /** Where the piece's origin is, seen from its physics body's own frame (MuJoCo axes). */
  private localPosition(a: Attached, out: THREE.Vector3) {
    out.setFromMatrixPosition(a.node.matrixWorld).applyMatrix4(mjToThreeInv);
    return out.applyMatrix4(this.bodyMatrixMj(a.bodyId, this.now).invert());
  }

  static async load(url: string, physics: PhysicsBody): Promise<VisualRobot> {
    const gltf = await new GLTFLoader().loadAsync(url);
    return new VisualRobot(gltf.scene, physics);
  }

  /** The physics body's world transform (MuJoCo axes) as a 4x4 matrix. */
  private bodyMatrixMj(id: number, out: THREE.Matrix4) {
    const p = this.physics.data.xpos;
    const r = this.physics.data.xmat;
    return out.set(
      r[9 * id + 0], r[9 * id + 1], r[9 * id + 2], p[3 * id + 0],
      r[9 * id + 3], r[9 * id + 4], r[9 * id + 5], p[3 * id + 1],
      r[9 * id + 6], r[9 * id + 7], r[9 * id + 8], p[3 * id + 2],
      0, 0, 0, 1,
    );
  }

  /** Move the cartoon bones to match the physics body. Call once per frame. */
  update() {
    for (const d of this.driven) {
      // how far this body has moved from rest, written in three.js axes:
      //   move = convert * (now * rest^-1) * convert^-1
      this.bodyMatrixMj(d.bodyId, this.now);
      this.move.copy(mjToThree).multiply(this.now).multiply(d.restInvMj).multiply(mjToThreeInv);
      // the bone goes where it was at rest, moved by that much
      this.world.copy(this.move).multiply(d.restWorld);
      // a bone stores its position relative to its parent: local = parent^-1 * world
      const parent = d.node.parent!;
      d.node.matrix.copy(parent.matrixWorld).invert().multiply(this.world);
      d.node.matrixWorld.copy(this.world);
      d.node.matrixWorldNeedsUpdate = true; // so everything attached to it gets updated too
    }
  }

  /** Check 2: how far (metres) the worst cartoon piece has slid away from its physics body.
   *  If every piece stays glued to its body this is about 0.0001 at all times. */
  maxDrift(): number {
    this.root.updateMatrixWorld(true);
    const p = new THREE.Vector3();
    let worst = 0;
    for (const a of this.attached) {
      worst = Math.max(worst, this.localPosition(a, p).distanceTo(a.localAtRest));
    }
    return worst;
  }
}
