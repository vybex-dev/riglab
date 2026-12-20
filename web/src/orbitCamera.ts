// Lightweight spherical orbit camera controller for main-thread <canvas> elements
// driving an OffscreenCanvas WebGL scene inside a Web Worker (zero Three.js dependency).

export type CameraViewName = "angle" | "side" | "chase" | "front" | "top";

export type SphericalPose = {
  radius: number;
  phi: number;
  theta: number;
};

export const CAMERA_VIEWS: Record<CameraViewName, [number, number, number]> = {
  angle: [-4.2, 2.25, -2.7],
  side: [-4.3, 0.85, 0],
  chase: [-0.8, 1.5, -4.0],
  front: [0.9, 1.2, 4.2],
  top: [0.001, 5.0, -0.9],
};

export const CAMERA_VIEW_NAMES = Object.keys(CAMERA_VIEWS) as CameraViewName[];

const MIN_RADIUS = 1.3;
const MAX_RADIUS = 9.0;
const MIN_PHI = 0.01;
const MAX_PHI = Math.PI / 2 - 0.03;

export function cartesianToSpherical(x: number, y: number, z: number): SphericalPose {
  const radius = Math.hypot(x, y, z);
  if (radius === 0) return { radius: MIN_RADIUS, phi: Math.PI / 3, theta: 0 };
  const cosPhi = Math.max(-1, Math.min(1, y / radius));
  return {
    radius,
    phi: Math.acos(cosPhi),
    theta: Math.atan2(x, z),
  };
}

export function sphericalToCartesian(s: SphericalPose): [number, number, number] {
  const sinPhiRadius = Math.sin(s.phi) * s.radius;
  return [
    sinPhiRadius * Math.sin(s.theta),
    Math.cos(s.phi) * s.radius,
    sinPhiRadius * Math.cos(s.theta),
  ];
}

export function clampSpherical(s: SphericalPose): SphericalPose {
  return {
    radius: Math.max(MIN_RADIUS, Math.min(MAX_RADIUS, s.radius)),
    phi: Math.max(MIN_PHI, Math.min(MAX_PHI, s.phi)),
    theta: s.theta,
  };
}

export type OrbitCameraOptions = {
  canvas: HTMLCanvasElement;
  reduceMotion: boolean;
  initialView?: CameraViewName;
  onChange: (pose: SphericalPose) => void;
  onInteract?: () => void;
};

export class OrbitCameraController {
  private readonly canvas: HTMLCanvasElement;
  private readonly reduceMotion: boolean;
  private readonly onChange: (pose: SphericalPose) => void;
  private readonly onInteract?: () => void;
  private readonly ac = new AbortController();

  private pose: SphericalPose;
  private tween: { from: SphericalPose; to: SphericalPose; t0: number } | null = null;
  private pointers = new Map<number, { x: number; y: number }>();
  private lastPinchDist = 0;

  constructor(opts: OrbitCameraOptions) {
    this.canvas = opts.canvas;
    this.reduceMotion = opts.reduceMotion;
    this.onChange = opts.onChange;
    this.onInteract = opts.onInteract;
    const v = CAMERA_VIEWS[opts.initialView ?? "angle"];
    this.pose = clampSpherical(cartesianToSpherical(v[0], v[1], v[2]));
    this.bindEvents();
    this.onChange({ ...this.pose });
  }

  private bindEvents() {
    const { signal } = this.ac;
    const el = this.canvas;

    el.addEventListener(
      "pointerdown",
      (e) => {
        if (e.button !== 0 && e.pointerType === "mouse") return;
        this.tween = null;
        this.onInteract?.();
        el.setPointerCapture?.(e.pointerId);
        this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (this.pointers.size === 2) {
          const pts = [...this.pointers.values()];
          this.lastPinchDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        }
      },
      { signal },
    );

    el.addEventListener(
      "pointermove",
      (e) => {
        const prev = this.pointers.get(e.pointerId);
        if (!prev) return;
        const next = { x: e.clientX, y: e.clientY };
        if (this.pointers.size === 1) {
          const dx = next.x - prev.x;
          const dy = next.y - prev.y;
          const h = Math.max(1, el.clientHeight || 400);
          this.pose = clampSpherical({
            radius: this.pose.radius,
            theta: this.pose.theta - (2 * Math.PI * dx) / h,
            phi: this.pose.phi - (2 * Math.PI * dy) / h,
          });
          this.onChange({ ...this.pose });
        } else if (this.pointers.size === 2) {
          this.pointers.set(e.pointerId, next);
          const pts = [...this.pointers.values()];
          const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
          if (this.lastPinchDist > 0 && dist > 0) {
            this.pose = clampSpherical({
              ...this.pose,
              radius: this.pose.radius * (this.lastPinchDist / dist),
            });
            this.onChange({ ...this.pose });
          }
          this.lastPinchDist = dist;
          return;
        }
        this.pointers.set(e.pointerId, next);
      },
      { signal },
    );

    const dropPointer = (e: PointerEvent) => {
      this.pointers.delete(e.pointerId);
      if (this.pointers.size < 2) this.lastPinchDist = 0;
    };
    el.addEventListener("pointerup", dropPointer, { signal });
    el.addEventListener("pointercancel", dropPointer, { signal });

    el.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        this.tween = null;
        this.onInteract?.();
        const factor = Math.pow(0.95, -e.deltaY / 100);
        this.pose = clampSpherical({
          ...this.pose,
          radius: this.pose.radius * factor,
        });
        this.onChange({ ...this.pose });
      },
      { passive: false, signal },
    );
  }

  getPose(): SphericalPose {
    return { ...this.pose };
  }

  setPose(pose: SphericalPose) {
    this.tween = null;
    this.pose = clampSpherical(pose);
    this.onChange({ ...this.pose });
  }

  zoom(direction: number) {
    this.tween = null;
    this.onInteract?.();
    const factor = Math.pow(0.95, -direction * 2.4);
    this.pose = clampSpherical({
      ...this.pose,
      radius: this.pose.radius * factor,
    });
    this.onChange({ ...this.pose });
  }

  setView(name: CameraViewName) {
    const v = CAMERA_VIEWS[name];
    const to = clampSpherical(cartesianToSpherical(v[0], v[1], v[2]));
    if (this.reduceMotion) {
      this.tween = null;
      this.pose = to;
      this.onChange({ ...this.pose });
      return;
    }
    this.tween = {
      from: { ...this.pose },
      to,
      t0: performance.now(),
    };
  }

  /** Advance active view transition tween if running; returns true when pose changed. */
  tick(now: number): boolean {
    if (!this.tween) return false;
    const k = Math.min(1, (now - this.tween.t0) / 480);
    const e = 1 - Math.pow(1 - k, 3);
    const { from, to } = this.tween;
    let dTheta = to.theta - from.theta;
    dTheta = Math.atan2(Math.sin(dTheta), Math.cos(dTheta));
    this.pose = clampSpherical({
      radius: from.radius + (to.radius - from.radius) * e,
      phi: from.phi + (to.phi - from.phi) * e,
      theta: from.theta + dTheta * e,
    });
    if (k >= 1) this.tween = null;
    this.onChange({ ...this.pose });
    return true;
  }

  dispose() {
    this.ac.abort();
    this.pointers.clear();
  }
}
