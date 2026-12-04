// Phase 1, step 6a: load body/riglab.xml in the browser and run the same drop as
// tests/drop_test.py. If the browser prints the same numbers as Python, the physics agrees.
import loadMujoco from "@mujoco/mujoco";

const DROP_HEIGHT = 0.1; // metres, same as drop_test.py
const SECONDS = 3.0; // same as drop_test.py

const out = document.getElementById("out")!;
const lines: string[] = [];
function log(text: string) {
  lines.push(text);
  out.textContent = lines.join("\n");
}

async function main() {
  const mujoco = await loadMujoco();

  // The body file is a copy of body/riglab.xml (see "sync-body" in package.json).
  const xml = await (await fetch(import.meta.env.BASE_URL + "models/riglab.xml")).text();
  const model = mujoco.MjModel.from_xml_string(xml);
  const data = new mujoco.MjData(model);

  log(`loaded riglab.xml in the browser`);
  log(`  bodies ${model.nbody}, joints ${model.njnt}, motors ${model.nu}, timestep ${model.opt.timestep}`);
  const joints: string[] = [];
  for (let j = 1; j < model.njnt; j++) {
    joints.push(mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_JOINT.value, j));
  }
  log(`  joint order: ${joints.join(", ")}`);

  // Same experiment as drop_test.py: lift 10 cm, let go, 3 seconds, every motor told "angle 0".
  data.qpos[2] += DROP_HEIGHT;
  mujoco.mj_forward(model, data);
  const startZ = data.qpos[2];
  let minZ = startZ;
  let maxSpeed = 0;
  const steps = Math.floor(SECONDS / model.opt.timestep);
  for (let i = 0; i < steps; i++) {
    mujoco.mj_step(model, data);
    minZ = Math.min(minZ, data.qpos[2]);
    for (let k = 0; k < model.nv; k++) maxSpeed = Math.max(maxSpeed, Math.abs(data.qvel[k]));
  }
  let finalSpeed = 0;
  for (let k = 0; k < model.nv; k++) finalSpeed = Math.max(finalSpeed, Math.abs(data.qvel[k]));

  // Torso orientation is a quaternion (w, x, y, z) in qpos[3..6]. How upright is it?
  const [, qx, qy] = [data.qpos[3], data.qpos[4], data.qpos[5]];
  const upright = 1 - 2 * (qx * qx + qy * qy);

  log("");
  log("drop test, browser:");
  log(`start torso height ${startZ.toFixed(3)} m -> end ${data.qpos[2].toFixed(3)} m (lowest ${minZ.toFixed(3)} m)`);
  log(`fastest joint/body speed seen ${maxSpeed.toFixed(2)}, speed at the end ${finalSpeed.toFixed(3)}`);
  log(`torso uprightness at the end ${upright >= 0 ? "+" : ""}${upright.toFixed(2)} (1 = straight up)`);
  log("");
  log("Python (tests/drop_test.py) printed:");
  log("start torso height 0.501 m -> end 0.257 m (lowest 0.251 m)");
  log("fastest joint/body speed seen 5.00, speed at the end 0.035");
  log("torso uprightness at the end +0.35 (1 = straight up)");
  document.title = "DONE";
}

main().catch((e) => {
  log("ERROR: " + (e instanceof Error ? e.stack ?? e.message : String(e)));
  document.title = "ERROR";
});
