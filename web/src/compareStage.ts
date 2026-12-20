// Compare page: the look of the 3D test cell (sky, fog, camera views, start line, finish gantry).
// Nothing here touches physics. Everything is drawn in MuJoCo axes inside the body's root group
// (x = forward, y = left, z = up), so positions can be read straight from the challenge.
import * as THREE from "three";
import { MOUNTAIN_HEIGHT_M, type Challenge } from "./challenge.ts";

export const SKY_TOP = "#f4f7f9";
export const FOG_COLOR = 0xe1e7ec;

/** Camera offsets from the robot, in three.js axes (x = robot's left, y = up, z = forward). */
export const VIEWS = {
  angle: new THREE.Vector3(-4.2, 2.25, -2.7),
  side: new THREE.Vector3(-4.3, 0.85, 0),
  chase: new THREE.Vector3(-0.8, 1.5, -4.0),
  front: new THREE.Vector3(0.9, 1.2, 4.2),
  top: new THREE.Vector3(0.001, 5.0, -0.9),
} as const;
export type ViewName = keyof typeof VIEWS;
export const VIEW_NAMES = Object.keys(VIEWS) as ViewName[];

function make2dCanvas(width: number, height: number): HTMLCanvasElement | OffscreenCanvas {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(width, height);
  const c = document.createElement("canvas");
  c.width = width;
  c.height = height;
  return c;
}

/** A very soft vertical gradient: the sky behind the horizon. */
export function skyTexture(): THREE.Texture {
  const c = make2dCanvas(2, 256);
  const g = c.getContext("2d") as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  const grad = g.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0, SKY_TOP);
  grad.addColorStop(1, "#e1e7ec");
  g.fillStyle = grad;
  g.fillRect(0, 0, 2, 256);
  const t = new THREE.CanvasTexture(c as HTMLCanvasElement);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

let checker: THREE.CanvasTexture | null = null;
function checkerTexture(): THREE.CanvasTexture {
  if (checker) return checker;
  const c = make2dCanvas(32, 256);
  const g = c.getContext("2d") as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  for (let r = 0; r < 16; r++)
    for (let k = 0; k < 2; k++) {
      g.fillStyle = (r + k) % 2 ? "#0b1117" : "#ffffff";
      g.fillRect(k * 16, r * 16, 16, 16);
    }
  const tex = new THREE.CanvasTexture(c as HTMLCanvasElement);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.magFilter = THREE.NearestFilter;
  checker = tex;
  return tex;
}

/** Height of the ground at the finish line (m). Mirrors the shapes built in terrain.ts. */
export function goalHeight(c: Challenge): number {
  const tan = Math.tan((c.slope_deg * Math.PI) / 180);
  switch (c.ground) {
    case "stairs":
      return c.direction === "up" ? (c.steps * c.rise_cm) / 100 : 0;
    case "slope":
      return c.direction === "up" ? 6 * tan : 0; // the slope is 6 m long
    case "mountain":
      return MOUNTAIN_HEIGHT_M;
    case "rough":
      return c.rough_cm / 100; // bumps are up to this tall
    default:
      return 0;
  }
}

const HALF = 1.25; // half width of the markers across the lane (m)

function strip(w: number, material: THREE.Material, x: number, z: number): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.PlaneGeometry(w, 2 * HALF), material);
  m.position.set(x, 0, z + 0.004);
  m.renderOrder = 2;
  return m;
}

/**
 * Add a start line at x = 0 and, when the challenge has an end, a finish gantry.
 * `root` is the body's group, so everything is disposed together with the body.
 */
export function addCourseMarkers(root: THREE.Object3D, c: Challenge, goalX: number | null, startZ: number) {
  const start = strip(
    0.05,
    new THREE.MeshBasicMaterial({ color: 0x0b1117, transparent: true, opacity: 0.5, polygonOffset: true, polygonOffsetFactor: -2 }),
    0,
    startZ,
  );
  root.add(start);
  if (goalX === null) return;

  const base = goalHeight(c);
  const line = strip(
    0.3,
    new THREE.MeshBasicMaterial({ map: checkerTexture(), transparent: true, opacity: 0.92, polygonOffset: true, polygonOffsetFactor: -2 }),
    goalX,
    base,
  );
  root.add(line);

  const H = 1.0;
  const postMat = new THREE.MeshStandardMaterial({ color: 0x1a222b, roughness: 0.5, metalness: 0.3 });
  for (const y of [-HALF, HALF]) {
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, H, 12).rotateX(Math.PI / 2), postMat);
    post.position.set(goalX, y, base + H / 2);
    post.castShadow = true;
    root.add(post);
  }
  const beam = new THREE.Mesh(
    new THREE.BoxGeometry(0.05, 2 * HALF + 0.04, 0.045),
    new THREE.MeshBasicMaterial({ color: 0x14804a }),
  );
  beam.position.set(goalX, 0, base + H);
  root.add(beam);
  // A faint "light curtain" between the posts, so the line reads from a distance.
  const curtain = new THREE.Mesh(
    new THREE.PlaneGeometry(2 * HALF, H).rotateX(Math.PI / 2).rotateZ(Math.PI / 2),
    new THREE.MeshBasicMaterial({ color: 0x14804a, transparent: true, opacity: 0.07, side: THREE.DoubleSide, depthWrite: false }),
  );
  curtain.position.set(goalX, 0, base + H / 2);
  root.add(curtain);
}

/** 105 blue height-scan rays + hit dots drawn in MuJoCo space inside `root`. */
export function createScanOverlay(root: THREE.Object3D, count = 105) {
  const lineGeo = new THREE.BufferGeometry();
  lineGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(count * 6), 3));
  const lines = new THREE.LineSegments(lineGeo, new THREE.LineBasicMaterial({ color: 0x2f6fe4, transparent: true, opacity: 0.35 }));
  const dotGeo = new THREE.BufferGeometry();
  dotGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(count * 3), 3));
  const dots = new THREE.Points(dotGeo, new THREE.PointsMaterial({ color: 0x2f6fe4, size: 0.032 }));
  // The points are rewritten every frame but three.js caches a bounding sphere from the first (all-zero)
  // positions. Without this, the rays vanish once the origin leaves the camera view.
  lines.frustumCulled = false;
  dots.frustumCulled = false;
  root.add(lines, dots);
  return {
    sync(scanStarts: Float32Array, scanHits: Float32Array, visible: boolean) {
      lines.visible = visible;
      dots.visible = visible;
      if (!visible) return;
      const posAttr = lineGeo.getAttribute("position") as THREE.BufferAttribute;
      const arr = posAttr.array as Float32Array;
      for (let i = 0; i < count; i++) {
        arr[6 * i + 0] = scanStarts[3 * i + 0];
        arr[6 * i + 1] = scanStarts[3 * i + 1];
        arr[6 * i + 2] = scanStarts[3 * i + 2];
        arr[6 * i + 3] = scanHits[3 * i + 0];
        arr[6 * i + 4] = scanHits[3 * i + 1];
        arr[6 * i + 5] = scanHits[3 * i + 2];
      }
      posAttr.needsUpdate = true;
      const dotAttr = dotGeo.getAttribute("position") as THREE.BufferAttribute;
      (dotAttr.array as Float32Array).set(scanHits);
      dotAttr.needsUpdate = true;
    },
  };
}
