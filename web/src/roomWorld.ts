// Room safety, step 4: put the room into MuJoCo.
//
// The robot's own file (riglab.xml) already has the floor. We add:
//   - four low walls,
//   - one box per piece of furniture,
//   - one capsule per person, on a "mocap" body (a body we move by hand every decision).
//
// With a second floor (roomFloors.ts) the platform and the stairs or ramp are the terrain the robot walks on.
// They ARE world geoms, so the scan sees them (it must). The railings and side walls are not terrain: they
// stay in their own body and the scan ignores them, like furniture and people.
//
// IMPORTANT for the height scan: the policy's scan only looks at geoms of group 3, and PolicyRunner
// puts every geom that belongs to the world body (body 0) into group 3. So walls, furniture and
// people are all put inside their OWN bodies (not body 0). They keep group 0 and the scan rays
// pass straight through them: the scan sees the floor only. (tools/room_check.mjs proves it.)
//
// Furniture and people collide with the robot (contype 1 / conaffinity 2, like the floor). The robot's
// arms have contype 0 / conaffinity 0 in riglab.xml, so arms collide with nothing. That is part of
// this model, and the report says so.
import { PhysicsBody } from "./physicsBody.ts";
import { PERSON_HEIGHT, PERSON_RADIUS, type Crowd } from "./roomPeople.ts";
import { railBoxes, terrainBoxes, type SolidBox } from "./roomFloors.ts";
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
export const PERSON_COLORS = ["0.86 0.45 0.40", "0.40 0.62 0.84", "0.90 0.72 0.30", "0.55 0.45 0.78", "0.36 0.72 0.60", "0.88 0.55 0.72", "0.70 0.60 0.45", "0.45 0.50 0.58"];

export type ContactTarget = { kind: "wall" | "furniture" | "person"; index: number; label: string };

const f = (n: number) => n.toFixed(4);

/** A box as a MuJoCo geom; `rgba` null = see-through (we draw it ourselves). */
function geomOf(b: SolidBox, rgba: string | null): string {
  const quat = b.tilt ? ` quat="${f(Math.cos(b.tilt / 2))} 0 ${f(-Math.sin(b.tilt / 2))} 0"` : "";
  return `<geom name="${b.name}" type="box" pos="${f(b.x)} ${f(b.y)} ${f(b.z)}"${quat} size="${f(b.hx)} ${f(b.hy)} ${f(b.hz)}" rgba="${rgba ?? "0.9 0.9 0.9 0"}" ${COLLIDE}/>`;
}

/** The robot's file plus this room. Walls, furniture and people each live in their own body. */
export function roomXml(baseXml: string, layout: RoomLayout, nPeople: number): string {
  const { length: L, width: W } = layout;
  const t = WALL_THICK;
  const plan = layout.floors;
  const wallH = WALL_HEIGHT + (plan ? plan.height : 0); // tall enough to stand beside the second floor too
  const hz = wallH / 2;
  // The walls and furniture are drawn by roomView.ts (sharp boxes), so MuJoCo's own copy is made see-through (alpha 0).
  const hidden = 'rgba="0.9 0.9 0.9 0"';
  let s = "";
  if (plan) for (const b of terrainBoxes(plan, L, layout.width)) s += geomOf(b, `${b.rgb ?? "0.8 0.72 0.58"} 1`) + "\n"; // world geoms: terrain
  s += `<body name="room_walls">`;
  s += `<geom name="wall_south" type="box" pos="${f(L / 2)} ${f(-W / 2 - t / 2)} ${f(hz)}" size="${f(L / 2 + t)} ${f(t / 2)} ${f(hz)}" ${hidden} ${COLLIDE}/>`;
  s += `<geom name="wall_north" type="box" pos="${f(L / 2)} ${f(W / 2 + t / 2)} ${f(hz)}" size="${f(L / 2 + t)} ${f(t / 2)} ${f(hz)}" ${hidden} ${COLLIDE}/>`;
  s += `<geom name="wall_west" type="box" pos="${f(-t / 2)} 0 ${f(hz)}" size="${f(t / 2)} ${f(W / 2)} ${f(hz)}" ${hidden} ${COLLIDE}/>`;
  s += `<geom name="wall_east" type="box" pos="${f(L + t / 2)} 0 ${f(hz)}" size="${f(t / 2)} ${f(W / 2)} ${f(hz)}" ${hidden} ${COLLIDE}/>`;
  if (plan) for (const b of railBoxes(plan, W)) s += geomOf(b, null);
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

/** The MuJoCo binding's `data.contact` makes a NEW copy of the contact list on every access, and the copy must be freed by hand. */
type Freeable = { delete(): void; isDeleted?(): boolean };

/**
 * PolicyRunner.decide() and FallDetector.check() read `data.contact` and never free the copy, which leaks
 * about 78 KB per decision: a 40-run batch runs the browser's 2 GB WebAssembly memory out. We cannot change
 * those two files, so this hands them exactly the same copy as before but remembers it, and flush() frees
 * every copy once the decision is finished. Nothing they read changes. (Found in stage 2; see ROOM_PROGRESS.md.)
 */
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
  body: PhysicsBody;
  /** Frees the contact-list copies made since the last call. RoomSim calls it after every decision. */
  guard: { flush(): void };
  /** MuJoCo's mocap slot of each person (to write their position). */
  mocap: number[];
  /** Height of the second floor (0 when there is none): people on it stand this much higher. */
  floorHeight: number;
  /** What each room geom is, by geom id. Any contact between one of these and another geom is a robot touch. */
  targets: Map<number, ContactTarget>;
  nPeople: number;
};

export async function buildRoomBody(baseXml: string, layout: RoomLayout, nPeople: number): Promise<RoomBody> {
  const body = await PhysicsBody.fromXml(roomXml(baseXml, layout, nPeople));
  const { mujoco, model } = body;
  const geomType = mujoco.mjtObj.mjOBJ_GEOM.value;
  const bodyType = mujoco.mjtObj.mjOBJ_BODY.value;
  const targets = new Map<number, ContactTarget>();
  for (const name of ["wall_south", "wall_north", "wall_west", "wall_east"]) {
    targets.set(mujoco.mj_name2id(model, geomType, name), { kind: "wall", index: 0, label: name.replace("_", " ") });
  }
  if (layout.floors)
    for (const b of railBoxes(layout.floors, layout.width))
      targets.set(mujoco.mj_name2id(model, geomType, b.name), { kind: "wall", index: 0, label: b.name.startsWith("rail") ? "railing" : "stair wall" });
  layout.items.forEach((it, i) => {
    targets.set(mujoco.mj_name2id(model, geomType, `furn_${i}_${it.kind}`), { kind: "furniture", index: i, label: it.id });
  });
  const mocap: number[] = [];
  for (let i = 0; i < nPeople; i++) {
    targets.set(mujoco.mj_name2id(model, geomType, `person_${i}_geom`), { kind: "person", index: i, label: `person ${i + 1}` });
    mocap.push(model.body_mocapid[mujoco.mj_name2id(model, bodyType, `person_${i}`)]);
  }
  for (const id of targets.keys()) if (id < 0) throw new Error("a room geom was not found in the compiled model");
  const rb: RoomBody = { body, guard: guardContacts(body.data), mocap, targets, nPeople, floorHeight: layout.floors?.height ?? 0 };
  return rb;
}

/** Copy the people's positions into MuJoCo (they take effect at the next physics step). */
export function writePeople(rb: RoomBody, crowd: Crowd) {
  const mp = rb.body.data.mocap_pos;
  crowd.people.forEach((p, i) => {
    const k = 3 * rb.mocap[i];
    mp[k] = p.x;
    mp[k + 1] = p.y;
    mp[k + 2] = (p.floor === 1 && rb.floorHeight ? rb.floorHeight : 0) + PERSON_HEIGHT / 2;
  });
}

/** Stand the robot at the layout's start, facing along its route. Call after PolicyRunner.reset(). */
export function placeRobot(rb: RoomBody, layout: RoomLayout) {
  const { mujoco, model, data } = rb.body;
  data.qpos[0] = layout.start.x;
  data.qpos[1] = layout.start.y;
  data.qpos[3] = Math.cos(layout.startYaw / 2); // turn about the vertical axis only
  data.qpos[4] = 0;
  data.qpos[5] = 0;
  data.qpos[6] = Math.sin(layout.startYaw / 2);
  mujoco.mj_forward(model, data);
}
