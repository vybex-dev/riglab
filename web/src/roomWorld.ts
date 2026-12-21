// Room safety, step 4: put the room into MuJoCo.
//
// Elevated floor slabs, landings, and stairs/ramps become WORLD geoms (body 0 -> group 3), so the
// policy's height scan sees them as terrain. Walls, 4 structural pillars, railings, furniture, and
// people live in their own bodies (group 0) so the height scan passes straight through them.
import { PhysicsCore } from "./physicsCore.ts";
import { PERSON_HEIGHT, PERSON_RADIUS, type Crowd } from "./roomPeople.ts";
import { pillarBoxes, railBoxes, terrainBoxes, type SolidBox } from "./roomFloors.ts";
import type { RoomLayout } from "./roomLayout.ts";
import type { FurnitureKind } from "./roomSpec.ts";

export const WALL_HEIGHT = 0.6;
const WALL_THICK = 0.1;
const COLLIDE = 'contype="1" conaffinity="2"';

export const KIND_COLOR: Record<FurnitureKind, string> = {
  table: "0.74 0.56 0.36",
  chair: "0.58 0.42 0.27",
  sofa: "0.52 0.58 0.66",
  shelf: "0.42 0.32 0.24",
  plant: "0.32 0.60 0.36",
  box: "0.80 0.68 0.46",
};
export const PERSON_COLORS = [
  "0.86 0.45 0.40",
  "0.40 0.62 0.84",
  "0.90 0.72 0.30",
  "0.55 0.45 0.78",
  "0.36 0.72 0.60",
  "0.88 0.55 0.72",
  "0.70 0.60 0.45",
  "0.45 0.50 0.58",
];

export type ContactTarget = { kind: "wall" | "furniture" | "person"; index: number; label: string };

const f = (n: number) => n.toFixed(4);

/** A box as a MuJoCo geom; `rgba` null = see-through (drawn by roomView.ts). */
function geomOf(b: SolidBox, rgba: string | null): string {
  const quat = b.quat ? ` quat="${b.quat.map(f).join(" ")}"` : "";
  return `<geom name="${b.name}" type="box" pos="${f(b.x)} ${f(b.y)} ${f(b.z)}"${quat} size="${f(b.hx)} ${f(b.hy)} ${f(b.hz)}" rgba="${rgba ?? "0.9 0.9 0.9 0"}" ${COLLIDE}/>`;
}

/** The robot's file plus this room. Walls, pillars, railings, furniture and people each live in their own body. */
export function roomXml(baseXml: string, layout: RoomLayout, nPeople: number): string {
  const { length: L, width: W } = layout;
  const t = WALL_THICK;
  const plan = layout.floors;
  const topH = plan ? plan.heights[plan.heights.length - 1] : 0;
  const wallH = WALL_HEIGHT + topH;
  const hz = wallH / 2;
  const hidden = 'rgba="0.9 0.9 0.9 0"';
  let s = "";
  if (plan) for (const b of terrainBoxes(plan, L, W)) s += geomOf(b, `${b.rgb ?? "0.8 0.72 0.58"} 1`) + "\n";
  s += `<body name="room_walls">`;
  s += `<geom name="wall_south" type="box" pos="${f(L / 2)} ${f(-W / 2 - t / 2)} ${f(hz)}" size="${f(L / 2 + t)} ${f(t / 2)} ${f(hz)}" ${hidden} ${COLLIDE}/>`;
  s += `<geom name="wall_north" type="box" pos="${f(L / 2)} ${f(W / 2 + t / 2)} ${f(hz)}" size="${f(L / 2 + t)} ${f(t / 2)} ${f(hz)}" ${hidden} ${COLLIDE}/>`;
  s += `<geom name="wall_west" type="box" pos="${f(-t / 2)} 0 ${f(hz)}" size="${f(t / 2)} ${f(W / 2)} ${f(hz)}" ${hidden} ${COLLIDE}/>`;
  s += `<geom name="wall_east" type="box" pos="${f(L + t / 2)} 0 ${f(hz)}" size="${f(t / 2)} ${f(W / 2)} ${f(hz)}" ${hidden} ${COLLIDE}/>`;
  if (plan) {
    for (const b of railBoxes(plan, W)) s += geomOf(b, null);
    for (const b of pillarBoxes(plan)) s += geomOf(b, null);
  }
  (layout.walls ?? []).forEach((r, i) => {
    s += geomOf({ name: `wall_in_${i}`, x: r.x, y: r.y, z: WALL_HEIGHT / 2, hx: r.hx, hy: r.hy, hz: WALL_HEIGHT / 2 }, null);
  });
  s += `</body>\n`;
  layout.items.forEach((it, i) => {
    s += `<body name="furn_${i}" pos="${f(it.x)} ${f(it.y)} ${f(it.z0)}">`;
    s += `<geom name="furn_${i}_${it.kind}" type="box" pos="0 0 ${f(it.h / 2)}" size="${f(it.hx)} ${f(it.hy)} ${f(it.h / 2)}" ${hidden} ${COLLIDE}/>`;
    s += `</body>\n`;
  });
  for (let i = 0; i < nPeople; i++) {
    const half = PERSON_HEIGHT / 2 - PERSON_RADIUS;
    s += `<body name="person_${i}" mocap="true" pos="0 0 ${f(PERSON_HEIGHT / 2)}">`;
    s += `<geom name="person_${i}_geom" type="capsule" size="${f(PERSON_RADIUS)} ${f(half)}" rgba="${PERSON_COLORS[i % PERSON_COLORS.length]} 1" ${COLLIDE}/>`;
    s += `</body>\n`;
  }
  return baseXml.replace("</worldbody>", s + "</worldbody>");
}

type Freeable = { delete(): void; isDeleted?(): boolean };

function guardContacts(data: object): { flush(): void } {
  const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(data), "contact");
  const real = desc?.get;
  if (!real) return { flush() {} };
  const pending: Freeable[] = [];
  Object.defineProperty(data, "contact", {
    configurable: true,
    get() {
      const v = real.call(data) as Freeable;
      pending.push(v);
      return v;
    },
  });
  return {
    flush() {
      for (const v of pending) {
        try {
          if (!v.isDeleted?.()) v.delete();
        } catch {
          /* already freed */
        }
      }
      pending.length = 0;
    },
  };
}

export type RoomBody = {
  body: PhysicsCore;
  guard: { flush(): void };
  mocap: number[];
  /** Floor heights [0, H1, H2]: people stand at floorHeights[p.floor] + PERSON_HEIGHT / 2. */
  floorHeights: [number, number, number];
  targets: Map<number, ContactTarget>;
  nPeople: number;
};

export async function buildRoomBody(baseXml: string, layout: RoomLayout, nPeople: number): Promise<RoomBody> {
  const body = await PhysicsCore.fromXml(roomXml(baseXml, layout, nPeople));
  const { mujoco, model } = body;
  const geomType = mujoco.mjtObj.mjOBJ_GEOM.value;
  const bodyType = mujoco.mjtObj.mjOBJ_BODY.value;
  const targets = new Map<number, ContactTarget>();
  for (const name of ["wall_south", "wall_north", "wall_west", "wall_east"]) {
    targets.set(mujoco.mj_name2id(model, geomType, name), { kind: "wall", index: 0, label: name.replace("_", " ") });
  }
  (layout.walls ?? []).forEach((_, i) => {
    targets.set(mujoco.mj_name2id(model, geomType, `wall_in_${i}`), { kind: "wall", index: 0, label: "inside wall" });
  });
  if (layout.floors) {
    for (const b of railBoxes(layout.floors, layout.width)) {
      const label = b.name.includes("_w") ? "stair wall" : "railing";
      targets.set(mujoco.mj_name2id(model, geomType, b.name), { kind: "wall", index: 0, label });
    }
    for (const b of pillarBoxes(layout.floors)) {
      targets.set(mujoco.mj_name2id(model, geomType, b.name), { kind: "wall", index: 0, label: "pillar" });
    }
  }
  layout.items.forEach((it, i) => {
    targets.set(mujoco.mj_name2id(model, geomType, `furn_${i}_${it.kind}`), { kind: "furniture", index: i, label: it.id });
  });
  const mocap: number[] = [];
  for (let i = 0; i < nPeople; i++) {
    targets.set(mujoco.mj_name2id(model, geomType, `person_${i}_geom`), { kind: "person", index: i, label: `person ${i + 1}` });
    mocap.push(model.body_mocapid[mujoco.mj_name2id(model, bodyType, `person_${i}`)]);
  }
  for (const id of targets.keys()) if (id < 0) throw new Error("a room geom was not found in the compiled model");
  const h = layout.floors?.heights ?? [];
  const floorHeights: [number, number, number] = [0, h[0] ?? 0, h[1] ?? 0];
  return { body, guard: guardContacts(body.data), mocap, targets, nPeople, floorHeights };
}

/** Copy the people's positions into MuJoCo. */
export function writePeople(rb: RoomBody, crowd: Crowd) {
  const mp = rb.body.data.mocap_pos;
  crowd.people.forEach((p, i) => {
    const k = 3 * rb.mocap[i];
    mp[k] = p.x;
    mp[k + 1] = p.y;
    mp[k + 2] = rb.floorHeights[p.floor] + PERSON_HEIGHT / 2;
  });
}

/** Stand the robot at the layout's start, facing along its route. Call after PolicyRunner.reset(). */
export function placeRobot(rb: RoomBody, layout: RoomLayout) {
  const { mujoco, model, data } = rb.body;
  data.qpos[0] = layout.start.x;
  data.qpos[1] = layout.start.y;
  data.qpos[3] = Math.cos(layout.startYaw / 2);
  data.qpos[4] = 0;
  data.qpos[5] = 0;
  data.qpos[6] = Math.sin(layout.startYaw / 2);
  mujoco.mj_forward(model, data);
}
