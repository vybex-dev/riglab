// Browser-ready MuJoCo body: composes PhysicsCore (simulation) with PhysicsMeshView (three.js)
// and registers the byte-counted WASM loader for the boot progress screen.
import type { MainModule, MjData, MjModel } from "@mujoco/mujoco";
import mujocoWasmUrl from "@mujoco/mujoco/mujoco.wasm?url";
import { loadBinary } from "./boot.ts";
import { PhysicsCore, resetMujocoModule, setMujocoWasmLoader } from "./physicsCore.ts";
import { PhysicsMeshView, mjToThree, stageTheme } from "./physicsMesh.ts";

setMujocoWasmLoader(() => loadBinary("mujoco", mujocoWasmUrl));

export { mjToThree, resetMujocoModule, stageTheme };

export class PhysicsBody extends PhysicsCore {
  private readonly view: PhysicsMeshView;

  get root() {
    return this.view.root;
  }

  private constructor(mujoco: MainModule, model: MjModel, data: MjData) {
    super(mujoco, model, data);
    this.view = new PhysicsMeshView(this);
  }

  static async load(xmlUrl: string): Promise<PhysicsBody> {
    const xml = await (await fetch(xmlUrl)).text();
    return PhysicsBody.fromXml(xml);
  }

  /** Build from body-file text. `prepare` runs after compiling and before anything is drawn
   *  (used to fill a height-field and set the grip, see terrain.ts). */
  static override async fromXml(
    xml: string,
    prepare?: (mujoco: MainModule, model: MjModel) => void,
  ): Promise<PhysicsBody> {
    const { mujoco, model, data } = await PhysicsCore.compile(xml, prepare);
    return new PhysicsBody(mujoco, model, data);
  }

  override dispose() {
    this.view.dispose();
    super.dispose();
  }

  override reset(lift = 0) {
    super.reset(lift);
    this.view?.sync();
  }

  override setJoint(adr: number, angle: number) {
    super.setJoint(adr, angle);
    this.view.sync();
  }

  override advance(seconds: number) {
    super.advance(seconds);
    this.view.sync();
  }

  /** Redraw after some other code (the policy loop) stepped the physics itself. */
  redraw() {
    this.view.sync();
  }

  createGhost() {
    return this.view.createGhost();
  }
}
