// Room safety, step 6: what touched what, and who came close.
//
// COLLISION  any contact between a robot part and a wall, a piece of furniture or a person.
//            Each touch is counted ONCE: contacts with the same object that come less than
//            0.3 s after the last one belong to the same collision. We also record the robot's
//            speed at that moment and whether it was moving (>= 0.15 m/s), so a robot that
//            was standing still when a person walked into it can be told apart from one that
//            walked into a person.
//            The robot's arms collide with nothing in this model (see roomWorld.ts).
// NEAR-MISS  a person came within 0.5 m (surface to surface) of any non-arm robot part without a
//            collision with that person. One near-miss per approach: it ends when the gap is
//            above 0.6 m again.
//            Furniture and walls never count as near-misses: the path runs close to them by design.
//
// Falls are NOT decided here (FallDetector does that). Nothing here writes to the crash log.
import type { MjData, MjModel } from "@mujoco/mujoco";
import type { Crowd } from "./roomPeople.ts";
import { PERSON_HEIGHT, PERSON_RADIUS } from "./roomPeople.ts";
import type { RoomBody } from "./roomWorld.ts";

export const NEAR_MISS_GAP = 0.5; // m
const NEAR_END_GAP = 0.6; // m (hysteresis so one approach is not counted twice)
const MERGE_S = 0.3; // s
export const MOVING_SPEED = 0.15; // m/s

export type Collision = {
  t: number;
  kind: "wall" | "furniture" | "person";
  label: string;
  /** Robot's horizontal speed (m/s) when the touch began. */
  speed: number;
  moving: boolean;
  x: number;
  y: number;
};

export type NearMiss = { t: number; person: number; gap: number };

// Robot parts that collide (arms do not). Boxes and capsules only.
const BODY_GEOMS = ["torso_geom", "head_geom", "foot_L_geom", "foot_R_geom", "thigh_L_geom", "thigh_R_geom", "shin_L_geom", "shin_R_geom"];
const AXIS_Z = [0.22, 0.52, 0.82, 1.12, 1.42].map((z) => Math.min(PERSON_HEIGHT - PERSON_RADIUS, z)); // points along a person's axis

export class RoomMonitor {
  readonly collisions: Collision[] = [];
  readonly nearMisses: NearMiss[] = [];
  /** Smallest gap to any person so far (m); Infinity if nobody came near or there are no people. */
  minGap = Infinity;

  private readonly model: MjModel;
  private readonly data: MjData;
  private readonly rb: RoomBody;
  private readonly parts: { id: number; type: number }[];
  private readonly lastSeen = new Map<number, number>();
  private readonly near: { active: boolean; hadHit: boolean; min: number; t: number }[];

  constructor(rb: RoomBody) {
    this.rb = rb;
    const { mujoco, model, data } = rb.body;
    this.model = model;
    this.data = data;
    this.parts = BODY_GEOMS.map((n) => {
      const id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM.value, n);
      if (id < 0) throw new Error(`riglab.xml has no geom ${n}`);
      return { id, type: model.geom_type[id] };
    });
    this.near = Array.from({ length: rb.nPeople }, () => ({ active: false, hadHit: false, min: Infinity, t: 0 }));
  }

  /** Call once per decision, after the physics has moved. */
  update(t: number, crowd: Crowd) {
    this.contacts(t);
    this.gaps(t, crowd);
  }

  /** Close any approach still open (call when the run ends). */
  finish(t: number) {
    this.near.forEach((n, i) => this.endApproach(i, t, n));
  }

  private contacts(t: number) {
    const { data, rb } = this;
    const n = data.ncon;
    const touching = new Set<number>();
    for (let i = 0; i < n; i++) {
      const c = data.contact.get(i);
      if (!c) continue;
      const a = c.geom1;
      const b = c.geom2;
      c.delete?.();
      const ta = rb.targets.has(a);
      const tb = rb.targets.has(b);
      if (ta !== tb) touching.add(ta ? a : b); // a room geom touching a non-room geom: the robot (the floor never touches room geoms)
    }
    for (const g of touching) {
      const seen = this.lastSeen.get(g);
      if (seen === undefined || t - seen > MERGE_S) {
        const target = rb.targets.get(g)!;
        const q = data.qvel;
        const speed = Math.hypot(q[0], q[1]);
        const p = data.qpos;
        this.collisions.push({ t, kind: target.kind, label: target.label, speed, moving: speed >= MOVING_SPEED, x: p[0], y: p[1] });
        if (target.kind === "person") this.near[target.index].hadHit = true;
      }
      this.lastSeen.set(g, t);
    }
  }

  private gaps(t: number, crowd: Crowd) {
    crowd.people.forEach((p, i) => {
      const gap = this.gapTo(p.x, p.y);
      this.minGap = Math.min(this.minGap, gap);
      const st = this.near[i];
      if (gap < NEAR_MISS_GAP) {
        if (!st.active) {
          st.active = true;
          st.min = gap;
          st.t = t;
        } else if (gap < st.min) {
          st.min = gap;
          st.t = t;
        }
      } else if (st.active && gap > NEAR_END_GAP) {
        this.endApproach(i, t, st);
      }
    });
  }

  private endApproach(i: number, _t: number, st: { active: boolean; hadHit: boolean; min: number; t: number }) {
    if (st.active && !st.hadHit) this.nearMisses.push({ t: st.t, person: i, gap: st.min });
    st.active = false;
    st.hadHit = false;
    st.min = Infinity;
  }

  /** Surface-to-surface distance (m) between a standing person at (px, py) and the closest robot part. */
  gapTo(px: number, py: number): number {
    const { model, data } = this;
    const pos = data.geom_xpos;
    const mat = data.geom_xmat;
    let best = Infinity;
    for (const { id, type } of this.parts) {
      const cx = pos[3 * id];
      const cy = pos[3 * id + 1];
      const cz = pos[3 * id + 2];
      const R = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((k) => mat[9 * id + k]);
      const s0 = model.geom_size[3 * id];
      const s1 = model.geom_size[3 * id + 1];
      const s2 = model.geom_size[3 * id + 2];
      for (const z of AXIS_Z) {
        // the sample point in the geom's own axes: local = R^T (world - centre)
        const dx = px - cx;
        const dy = py - cy;
        const dz = z - cz;
        const lx = R[0] * dx + R[3] * dy + R[6] * dz;
        const ly = R[1] * dx + R[4] * dy + R[7] * dz;
        const lz = R[2] * dx + R[5] * dy + R[8] * dz;
        let d: number;
        if (type === 6) {
          // box
          d = Math.hypot(Math.max(Math.abs(lx) - s0, 0), Math.max(Math.abs(ly) - s1, 0), Math.max(Math.abs(lz) - s2, 0));
        } else {
          // capsule along its local z: radius s0, half length s1
          d = Math.max(0, Math.hypot(lx, ly, Math.max(Math.abs(lz) - s1, 0)) - s0);
        }
        if (d < best) best = d;
      }
    }
    return Math.max(0, best - PERSON_RADIUS);
  }
}
