// Room safety, step 6: what touched what, and who came close.
//
// COLLISION  any contact between a robot part and a wall, a piece of furniture or a person.
//            Each encounter is counted ONCE. Contact flickers on and off while a person leans on or
//            walks into the robot, so a pause in the contact does not end the encounter:
//              - person: it lasts until contact has been absent for 0.3 s AND the bodies are more than
//                5 cm apart (the gap is measured, see gapTo),
//              - furniture or wall: it lasts until contact has been absent for 1.0 s.
//            `rawContacts` also keeps the older, stricter count (a new one after only 0.3 s without
//            contact) so the report can show both. We also record the robot's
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
import type { FloorIndex } from "./roomSpec.ts";
import type { RoomBody } from "./roomWorld.ts";

export const NEAR_MISS_GAP = 0.5; // m
const NEAR_END_GAP = 0.6; // m (hysteresis so one approach is not counted twice)
const MERGE_S = 0.3; // s: the raw count, and the minimum pause for a person
const MERGE_OBJECT_S = 1.0; // s: pause that ends a furniture or wall encounter
const TOUCHING_GAP = 0.05; // m: closer than this, a person and the robot are still in the same encounter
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
  /** Contact onsets with only a 0.3 s merge (the first, stricter definition). Always >= collisions.length. */
  rawContacts = 0;

  private readonly model: MjModel;
  private readonly data: MjData;
  private readonly rb: RoomBody;
  private readonly parts: { id: number; type: number }[];
  private readonly lastSeen = new Map<number, number>();
  private readonly lastRaw = new Map<number, number>();
  private readonly gapNow: number[];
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
    this.gapNow = new Array(rb.nPeople).fill(Infinity);
    this.near = Array.from({ length: rb.nPeople }, () => ({ active: false, hadHit: false, min: Infinity, t: 0 }));
  }

  /** Call once per decision, after the physics has moved. */
  update(t: number, crowd: Crowd, robotFloor: FloorIndex | null = 0) {
    this.gaps(t, crowd, robotFloor); // first: the person encounters below need the current gaps
    this.contacts(t);
  }

  /** Close any approach still open (call when the run ends). */
  finish(t: number) {
    this.near.forEach((n, i) => this.endApproach(i, t, n));
  }

  private contacts(t: number) {
    const { data, rb } = this;
    const n = data.ncon;
    const touching = new Set<number>();
    const list = n > 0 ? data.contact : null; // one copy for the whole loop (RoomBody.guard frees it)
    for (let i = 0; i < n && list; i++) {
      const c = list.get(i);
      if (!c) continue;
      const a = c.geom1;
      const b = c.geom2;
      c.delete?.();
      const ta = rb.targets.has(a);
      const tb = rb.targets.has(b);
      if (ta !== tb) touching.add(ta ? a : b); // a room geom touching a non-room geom: the robot (the floor never touches room geoms)
    }
    for (const g of touching) {
      const raw = this.lastRaw.get(g);
      if (raw === undefined || t - raw > MERGE_S) this.rawContacts++;
      this.lastRaw.set(g, t);
    }
    for (const g of touching) {
      const seen = this.lastSeen.get(g);
      const target = rb.targets.get(g)!;
      const pause = target.kind === "person" ? MERGE_S : MERGE_OBJECT_S;
      if (seen === undefined || t - seen > pause) {
        const q = data.qvel;
        const speed = Math.hypot(q[0], q[1]);
        const p = data.qpos;
        this.collisions.push({ t, kind: target.kind, label: target.label, speed, moving: speed >= MOVING_SPEED, x: p[0], y: p[1] });
        if (target.kind === "person") this.near[target.index].hadHit = true;
      }
      this.lastSeen.set(g, t);
    }
    // A person still pressed against the robot (gap under 5 cm) is the same encounter even if the contact flickered.
    for (const [g, target] of rb.targets) {
      const seen = this.lastSeen.get(g);
      // Only an encounter that is still going on (seen within the last 0.3 s) is carried on. One that ended earlier is not revived.
      if (target.kind === "person" && !touching.has(g) && seen !== undefined && t - seen <= MERGE_S && this.gapNow[target.index] < TOUCHING_GAP) this.lastSeen.set(g, t);
    }
  }

  private gaps(t: number, crowd: Crowd, robotFloor: FloorIndex | null) {
    crowd.people.forEach((p, i) => {
      // A person on another floor (or beside the stairs while the robot is on them) is behind a wall: not a near-miss.
      const gap = robotFloor !== null && p.floor === robotFloor ? this.gapTo(p.x, p.y, this.rb.floorHeights[p.floor]) : Infinity;
      this.gapNow[i] = gap;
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
  gapTo(px: number, py: number, z0 = 0): number {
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
      for (const zz of AXIS_Z) {
        const z = zz + z0;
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
