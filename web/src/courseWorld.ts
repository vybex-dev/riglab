// Turns a Course into MuJoCo XML + a finish() callback, mirroring terrain.ts for multi-piece courses.
//
// Each friction zone gets its own <hfield> and <geom priority="2">, and stair steps become box geoms
// with priority="2" so ground friction always overrides the robot feet's friction. Stair ends also get
// "ledge" boxes (see courseSlabs) so the 0.3 m height-field never leaves a ramp or pit beside a stair.
import type { MainModule, MjModel } from "@mujoco/mujoco";
import type { Course, Patch } from "./course.ts";
import {
  LANE_HALF,
  buildCourseGeometry,
  gripAtLayout,
  pieceAtLayout,
  slabBox,
  type CourseSpan,
  type GripLookup,
  type PieceLookup,
} from "./courseGround.ts";
import type { World } from "./terrain.ts";

export type CourseWorld = World & {
  pieces: CourseSpan[];
  patches: Patch[];
  xEnd: number;
  minHeight: number;
  groundHash: string;
  pieceAt: (x: number) => PieceLookup | null;
  gripAt: (x: number) => GripLookup;
};

const COLLIDE = 'contype="1" conaffinity="2" priority="2"';
// One warm stone colour for all dry ground and stairs; the only other colour is the water blue of a
// slippery patch. physicsBody.ts reads these rgba values when it draws the world.
const HFIELD_RGBA = "0.64 0.60 0.54 1";
const STAIR_RGBA = "0.73 0.69 0.62 1";

/** Water blue for a slippery patch: deep blue when merely wet, pale icy cyan as grip approaches 0. */
export function patchRgba(grip: number): string {
  const t = Math.min(1, Math.max(0, (grip - 0.1) / 0.5)); // 0 = ice, 1 = wet (0.6)
  const lerp = (a: number, b: number) => (a + (b - a) * t).toFixed(3);
  return `${lerp(0.66, 0.12)} ${lerp(0.88, 0.44)} ${lerp(0.98, 0.84)} 1`;
}

const f = (n: number) => n.toFixed(4);

export function buildCourseWorld(baseXml: string, course: Course): CourseWorld {
  const geo = buildCourseGeometry(course);
  const { course: cleanedCourse, layout, slabs, zones, minHeight, groundHash } = geo;
  const safetyZ = Math.min(-0.4, minHeight - 0.5);

  let assets = "";
  let geoms = "";
  const geomGrips: { name: string; grip: number }[] = [];

  for (const z of zones) {
    const base = Math.max(0.05, z.elevation);
    const rgba = z.fromPatch ? patchRgba(z.grip) : HFIELD_RGBA;
    assets += `<hfield name="${z.name}" nrow="${layout.ny}" ncol="${z.columns}" size="${f(z.rx)} ${f(z.ry)} ${f(z.elevation)} ${f(base)}"/>`;
    const geomName = `${z.name}_hf`;
    geoms += `<geom name="${geomName}" type="hfield" hfield="${z.name}" pos="${f(z.xFirst + z.rx)} 0 ${f(z.lo)}" rgba="${rgba}" ${COLLIDE}/>`;
    geomGrips.push({ name: geomName, grip: z.grip });
  }

  for (const s of slabs) {
    const box = slabBox(s, safetyZ);
    const rgba = s.fromPatch ? patchRgba(s.grip) : STAIR_RGBA;
    const rot = box.quat ? ` quat="${box.quat.map((q) => q.toFixed(6)).join(" ")}"` : "";
    geoms +=
      `<geom name="${s.name}" type="box" pos="${f(box.cx)} 0 ${f(box.cz)}"${rot} ` +
      `size="${f(box.hx)} ${LANE_HALF} ${f(box.hz)}" rgba="${rgba}" ${COLLIDE}/>`;
    geomGrips.push({ name: s.name, grip: s.grip });
  }

  if (!baseXml.includes("</asset>") || !baseXml.includes("</worldbody>")) {
    throw new Error("riglab.xml has no <asset> or <worldbody>");
  }

  for (const [i, b] of (course.blocks ?? []).entries()) {
    const half = (-b.tilt_deg * Math.PI) / 360; // positive tilt rises going forward
    geoms +=
      `<geom name="design${i}" type="box" pos="${f(b.x + b.length / 2)} ${f(b.y)} ${f(b.z + b.height / 2)}" ` +
      `quat="${f(Math.cos(half))} 0 ${f(Math.sin(half))} 0" size="${f(b.length / 2)} ${f(b.width / 2)} ${f(b.height / 2)}" ` +
      `rgba="0.55 0.45 0.36 1" ${COLLIDE}/>`;
  }

  let xml = baseXml.replace(
    '<geom name="floor" type="plane"',
    `<geom name="floor" type="plane" pos="0 0 ${f(safetyZ)}" priority="2"`,
  );
  xml = xml.replace("</asset>", assets + "</asset>").replace("</worldbody>", geoms + "</worldbody>");

  const finish = (mujoco: MainModule, model: MjModel) => {
    const HFIELD_OBJ = mujoco.mjtObj.mjOBJ_HFIELD.value;
    const GEOM_OBJ = mujoco.mjtObj.mjOBJ_GEOM.value;

    for (const z of zones) {
      const id = mujoco.mj_name2id(model, HFIELD_OBJ, z.name);
      if (id < 0) throw new Error(`missing hfield ${z.name}`);
      model.hfield_data.set(z.heights, model.hfield_adr[id]);
    }

    const floorId = mujoco.mj_name2id(model, GEOM_OBJ, "floor");
    if (floorId >= 0) model.geom_friction[3 * floorId] = cleanedCourse.grip;

    for (const { name, grip } of geomGrips) {
      const g = mujoco.mj_name2id(model, GEOM_OBJ, name);
      if (g >= 0) model.geom_friction[3 * g] = grip;
    }
  };

  return {
    xml,
    spawnLift: 0,
    startPad: 1.0,
    goalX: layout.goalX,
    finish,
    pieces: layout.spans,
    patches: layout.patches,
    xEnd: layout.xEnd,
    minHeight,
    groundHash,
    pieceAt: (x: number) => pieceAtLayout(layout, x),
    gripAt: (x: number) => gripAtLayout(cleanedCourse, layout, x),
  };
}
