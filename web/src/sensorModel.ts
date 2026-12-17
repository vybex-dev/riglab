// Hardware-realistic sensor simulation and state estimation for PolicyRunner.
//
// Motivation: In ideal simulation, PolicyRunner feeds the policy oracle ground-truth torso linear
// velocity (qvel[0:3]) and an omnidirectional 15x7 downward raycast grid (including behind the torso).
// Real hardware has neither. This module provides three presets:
//
//   "ideal"          exact simulation state (matches training/scoring parity)
//   "noisy_sensors"  oracle kinematics/scan + realistic IMU, encoder, depth noise, and motor lag
//   "hardware_est"   NO qvel[0:3] and NO behind-torso rays:
//                      - torso velocity estimated from stance-foot leg kinematics + gyro (complementary filter)
//                      - forward-only depth frustum (x >= 0.15 m) + scrolling odometry elevation map for x < 0.15 m
//                      - IMU/encoder noise, depth dropout/quantization, and 1st-order actuator lag
export type SensorPreset = "ideal" | "noisy_sensors" | "hardware_est";

export type SensorConfig = {
  preset: SensorPreset;
  velocityMode: "oracle" | "kinematic_imu";
  scanMode: "oracle" | "forward_depth_map";
  angVelNoiseStd: number; // rad/s
  gravityNoiseStd: number; // unitless
  jointPosNoiseStd: number; // rad
  jointVelNoiseStd: number; // rad/s
  depthNoiseStd: number; // m
  depthQuantM: number; // m (0 = off)
  depthDropout: number; // 0..1 fraction of forward rays dropped to stale/max
  actuatorAlpha: number; // 0..1 (1 = instantaneous)
  seed: number;
};

export const SENSOR_PRESETS: Record<SensorPreset, Omit<SensorConfig, "seed">> = {
  ideal: {
    preset: "ideal",
    velocityMode: "oracle",
    scanMode: "oracle",
    angVelNoiseStd: 0,
    gravityNoiseStd: 0,
    jointPosNoiseStd: 0,
    jointVelNoiseStd: 0,
    depthNoiseStd: 0,
    depthQuantM: 0,
    depthDropout: 0,
    actuatorAlpha: 1.0,
  },
  noisy_sensors: {
    preset: "noisy_sensors",
    velocityMode: "oracle",
    scanMode: "oracle",
    angVelNoiseStd: 0.04,
    gravityNoiseStd: 0.015,
    jointPosNoiseStd: 0.005,
    jointVelNoiseStd: 0.06,
    depthNoiseStd: 0.012,
    depthQuantM: 0.005,
    depthDropout: 0.02,
    actuatorAlpha: 0.85,
  },
  hardware_est: {
    preset: "hardware_est",
    velocityMode: "kinematic_imu",
    scanMode: "forward_depth_map",
    angVelNoiseStd: 0.04,
    gravityNoiseStd: 0.015,
    jointPosNoiseStd: 0.005,
    jointVelNoiseStd: 0.06,
    depthNoiseStd: 0.015,
    depthQuantM: 0.005,
    depthDropout: 0.03,
    actuatorAlpha: 0.78,
  },
};

export function makeSensorConfig(preset: SensorPreset = "ideal", seed = 1): SensorConfig {
  return { ...SENSOR_PRESETS[preset], seed };
}

/** Deterministic mulberry32 + Box-Muller Gaussian PRNG so sensor benchmarks are reproducible. */
class SeededRng {
  private state: number;
  private spare: number | null = null;
  constructor(seed: number) {
    this.state = (seed >>> 0) || 1;
  }
  uniform(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  gaussian(std: number): number {
    if (std <= 0) return 0;
    if (this.spare !== null) {
      const v = this.spare;
      this.spare = null;
      return v * std;
    }
    const u1 = Math.max(1e-7, this.uniform());
    const u2 = this.uniform();
    const mag = Math.sqrt(-2 * Math.log(u1));
    this.spare = mag * Math.sin(2 * Math.PI * u2);
    return mag * Math.cos(2 * Math.PI * u2) * std;
  }
}

export class HardwareSensorModel {
  cfg: SensorConfig;
  private rng: SeededRng;
  private readonly xGrid: number[];
  private readonly yGrid: number[];
  private readonly maxDist: number;
  private readonly nx: number;
  private readonly ny: number;

  // Kinematic velocity estimator state (torso frame)
  private velEst: [number, number, number] = [0, 0, 0];
  private prevFootTorso: [[number, number, number], [number, number, number]] | null = null;
  private prevTouching: [boolean, boolean] = [false, false];

  // Scrolling local elevation map (distance from torso down to ground) for blind/behind-torso cells
  private mapDist: Float32Array;
  private mapInitialized = false;

  // Diagnostics
  private velSqErr = 0;
  private velSamples = 0;
  private staleCells = 0;
  private totalCells = 0;

  constructor(cfg: SensorConfig, xGrid: number[], yGrid: number[], maxDist: number) {
    this.cfg = { ...cfg };
    this.rng = new SeededRng(cfg.seed);
    this.xGrid = xGrid;
    this.yGrid = yGrid;
    this.maxDist = maxDist;
    this.nx = xGrid.length;
    this.ny = yGrid.length;
    this.mapDist = new Float32Array(this.nx * this.ny);
    this.reset(0.355);
  }

  reset(nominalTorsoHeight = 0.355) {
    this.rng = new SeededRng(this.cfg.seed);
    this.velEst = [0, 0, 0];
    this.prevFootTorso = null;
    this.prevTouching = [false, false];
    this.mapDist.fill(Math.min(this.maxDist, Math.max(0.05, nominalTorsoHeight)));
    this.mapInitialized = false;
    this.velSqErr = 0;
    this.velSamples = 0;
    this.staleCells = 0;
    this.totalCells = 0;
  }

  setPreset(preset: SensorPreset) {
    const seed = this.cfg.seed;
    this.cfg = makeSensorConfig(preset, seed);
    this.reset();
  }

  /** Noisy angular velocity (gyro) and projected gravity. */
  corruptImu(angVel: [number, number, number], grav: [number, number, number]): {
    angVel: [number, number, number];
    grav: [number, number, number];
  } {
    const { angVelNoiseStd: wa, gravityNoiseStd: wg } = this.cfg;
    const outW: [number, number, number] = [
      angVel[0] + this.rng.gaussian(wa),
      angVel[1] + this.rng.gaussian(wa),
      angVel[2] + this.rng.gaussian(wa),
    ];
    let gx = grav[0] + this.rng.gaussian(wg);
    let gy = grav[1] + this.rng.gaussian(wg);
    let gz = grav[2] + this.rng.gaussian(wg);
    const norm = Math.hypot(gx, gy, gz) || 1;
    gx /= norm;
    gy /= norm;
    gz /= norm;
    return { angVel: outW, grav: [gx, gy, gz] };
  }

  corruptJointPos(val: number): number {
    return val + this.rng.gaussian(this.cfg.jointPosNoiseStd);
  }

  corruptJointVel(val: number): number {
    return val + this.rng.gaussian(this.cfg.jointVelNoiseStd);
  }

  /**
   * Estimate torso linear velocity in torso frame WITHOUT reading qvel[0:3].
   * Uses stance-foot positions in the torso frame (which depend only on joint angles) + gyro:
   *   v_torso_b = -(v_foot_b + omega_b x p_foot_b)
   */
  estimateVelocity(
    dt: number,
    trueVelTorso: [number, number, number],
    noisyGyro: [number, number, number],
    footPosTorso: [[number, number, number], [number, number, number]],
    footTouching: [boolean, boolean],
  ): [number, number, number] {
    if (this.cfg.velocityMode === "oracle") {
      this.velEst = [...trueVelTorso];
      return [...trueVelTorso];
    }

    if (!this.prevFootTorso || dt <= 1e-6) {
      this.prevFootTorso = [[...footPosTorso[0]], [...footPosTorso[1]]];
      this.prevTouching = [...footTouching];
      return [...this.velEst];
    }

    let sumX = 0,
      sumY = 0,
      sumZ = 0,
      contacts = 0;

    for (let f = 0; f < 2; f++) {
      // Only trust leg kinematics when that foot was ALREADY in stance on the previous step (avoids touchdown impulse spikes).
      if (!footTouching[f] || !this.prevTouching[f]) continue;
      const p = footPosTorso[f];
      const prev = this.prevFootTorso[f];
      const vfx = (p[0] - prev[0]) / dt;
      const vfy = (p[1] - prev[1]) / dt;
      const vfz = (p[2] - prev[2]) / dt;
      // omega x p
      const wxpx = noisyGyro[1] * p[2] - noisyGyro[2] * p[1];
      const wxpy = noisyGyro[2] * p[0] - noisyGyro[0] * p[2];
      const wxpz = noisyGyro[0] * p[1] - noisyGyro[1] * p[0];
      const kx = -(vfx + wxpx);
      const ky = -(vfy + wxpy);
      const kz = -(vfz + wxpz);
      // Reject unphysical slip/impact spikes (> 2.5 m/s jump in one 20ms step)
      if (Math.hypot(kx - this.velEst[0], ky - this.velEst[1]) > 2.0) continue;
      sumX += kx;
      sumY += ky;
      sumZ += kz;
      contacts++;
    }
    this.prevFootTorso = [[...footPosTorso[0]], [...footPosTorso[1]]];
    this.prevTouching = [...footTouching];

    if (contacts > 0) {
      const kx = sumX / contacts;
      const ky = sumY / contacts;
      const kz = sumZ / contacts;
      const gain = 0.45; // smooth complementary blend
      this.velEst[0] = (1 - gain) * this.velEst[0] + gain * kx;
      this.velEst[1] = (1 - gain) * this.velEst[1] + gain * ky;
      this.velEst[2] = (1 - gain) * this.velEst[2] + gain * kz;
    } else {
      // Airborne or newly touching down: gentle momentum decay
      this.velEst[0] *= 0.96;
      this.velEst[1] *= 0.96;
      this.velEst[2] *= 0.9;
    }

    const err2 =
      (this.velEst[0] - trueVelTorso[0]) ** 2 +
      (this.velEst[1] - trueVelTorso[1]) ** 2 +
      (this.velEst[2] - trueVelTorso[2]) ** 2;
    this.velSqErr += err2;
    this.velSamples++;
    return [...this.velEst];
  }

  /**
   * Whether grid cell (gx, gy) lies inside a forward-facing RGB-D camera frustum.
   * Cells under or behind the torso (gx < 0.15 m) cannot be directly observed and must come
   * from the scrolling odometry elevation map.
   */
  isForwardVisible(gx: number, gy: number): boolean {
    if (this.cfg.scanMode === "oracle") return true;
    return gx >= 0.15 && Math.abs(gy) <= 0.16 + 0.45 * gx;
  }

  /**
   * Update and return the 105-element height scan from live rays (oracle or forward frustum)
   * plus odometry-propagated local elevation memory for blind/behind-torso cells.
   */
  processHeightScan(dt: number, liveRays: Float32Array, visibleMask: Uint8Array): number[] {
    if (this.cfg.scanMode === "oracle" && this.cfg.depthNoiseStd === 0 && this.cfg.depthQuantM === 0 && this.cfg.depthDropout === 0) {
      return Array.from(liveRays);
    }

    // Initialize map on first observation from visible cells + median visible height for blind cells
    if (!this.mapInitialized) {
      this.mapInitialized = true;
      const visVals: number[] = [];
      for (let i = 0; i < liveRays.length; i++) {
        if (visibleMask[i] === 1) visVals.push(liveRays[i]);
      }
      visVals.sort((a, b) => a - b);
      const fallback = visVals.length ? visVals[Math.floor(visVals.length / 2)] : this.mapDist[0];
      for (let i = 0; i < liveRays.length; i++) {
        this.mapDist[i] = visibleMask[i] === 1 ? liveRays[i] : fallback;
      }
    } else if (this.cfg.scanMode === "forward_depth_map") {
      // Shift previous local map backwards by estimated forward/lateral displacement
      const dx = this.velEst[0] * dt;
      const dy = this.velEst[1] * dt;
      const dz = this.velEst[2] * dt;
      const stepX = this.nx > 1 ? this.xGrid[1] - this.xGrid[0] : 0.1;
      const stepY = this.ny > 1 ? this.yGrid[1] - this.yGrid[0] : 0.1;
      const prev = Float32Array.from(this.mapDist);
      for (let ix = 0; ix < this.nx; ix++) {
        const srcIx = Math.max(0, Math.min(this.nx - 1, ix + dx / stepX));
        const ix0 = Math.floor(srcIx);
        const ix1 = Math.min(this.nx - 1, ix0 + 1);
        const fx = srcIx - ix0;
        for (let iy = 0; iy < this.ny; iy++) {
          const srcIy = Math.max(0, Math.min(this.ny - 1, iy + dy / stepY));
          const iy0 = Math.floor(srcIy);
          const iy1 = Math.min(this.ny - 1, iy0 + 1);
          const fy = srcIy - iy0;
          const v00 = prev[ix0 * this.ny + iy0];
          const v10 = prev[ix1 * this.ny + iy0];
          const v01 = prev[ix0 * this.ny + iy1];
          const v11 = prev[ix1 * this.ny + iy1];
          const interp = (1 - fx) * ((1 - fy) * v00 + fy * v01) + fx * ((1 - fy) * v10 + fy * v11);
          this.mapDist[ix * this.ny + iy] = Math.min(this.maxDist, Math.max(0.02, interp - dz));
        }
      }
    }

    const out = new Array<number>(liveRays.length);
    for (let i = 0; i < liveRays.length; i++) {
      const visible = visibleMask[i] === 1 && this.rng.uniform() >= this.cfg.depthDropout;
      if (visible) {
        let d = liveRays[i] + this.rng.gaussian(this.cfg.depthNoiseStd);
        if (this.cfg.depthQuantM > 0) {
          d = Math.round(d / this.cfg.depthQuantM) * this.cfg.depthQuantM;
        }
        d = Math.min(this.maxDist, Math.max(0.02, d));
        this.mapDist[i] = d;
        out[i] = d;
      } else {
        this.staleCells++;
        out[i] = this.mapDist[i];
      }
      this.totalCells++;
    }
    return out;
  }

  /** Apply 1st-order actuator bandwidth lag when actuatorAlpha < 1. */
  filterCtrl(prev: Float64Array, target: number, idx: number): number {
    const a = this.cfg.actuatorAlpha;
    if (a >= 1) return target;
    return a * target + (1 - a) * prev[idx];
  }

  diagnostics(): { velRmseMps: number; staleScanFrac: number } {
    return {
      velRmseMps: this.velSamples > 0 ? Math.sqrt(this.velSqErr / this.velSamples) : 0,
      staleScanFrac: this.totalCells > 0 ? this.staleCells / this.totalCells : 0,
    };
  }
}
