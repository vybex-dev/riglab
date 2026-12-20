// Lock-free observation & telemetry ring buffer over SharedArrayBuffer,
// with an identical non-shared ArrayBuffer + postMessage fallback when crossOriginIsolated is false.

export const RING_CAPACITY = 64;
export const RING_OBS_SIZE = 153;
export const RING_ACT_SIZE = 12;
export const RING_QPOS_MAX = 32;
export const RING_META_SIZE = 16;
export const RING_SLOT_FLOATS = 216; // 16 meta + 153 obs + 12 action + 32 qpos + 3 pad

const CTRL_INT32_COUNT = 4;
const CTRL_BYTES = CTRL_INT32_COUNT * 4;
const CTRL_WRITE_SEQ = 0;
const CTRL_READ_SEQ = 1;
const CTRL_CAPACITY = 2;
const CTRL_STRIDE = 3;

export const META_TIME = 0;
export const META_X = 1;
export const META_Y = 2;
export const META_Z = 3;
export const META_VX = 4;
export const META_UPRIGHT = 5;
export const META_HEIGHT = 6;
export const META_EFFORT_L = 7;
export const META_EFFORT_R = 8;
export const META_SLIP_L = 9;
export const META_SLIP_R = 10;
export const META_SHOVE = 11;
export const META_FLAGS = 12;
export const META_STEPS = 13;
export const META_GOAL_X = 14;
export const META_NQ = 15;

export const OBS_OFFSET = RING_META_SIZE;
export const ACT_OFFSET = OBS_OFFSET + RING_OBS_SIZE;
export const QPOS_OFFSET = ACT_OFFSET + RING_ACT_SIZE;

export const FLAG_RUNNING = 1;
export const FLAG_DONE = 2;
export const FLAG_FELL = 4;
export const FLAG_FINISHED = 8;
export const FLAG_TIMED_OUT = 16;

export type RingFrameInput = {
  time: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  upright: number;
  height: number;
  leftEffort: number;
  rightEffort: number;
  leftSlip: boolean;
  rightSlip: boolean;
  shoveActive: boolean;
  flags: number;
  steps: number;
  goalX: number | null;
  obs?: ArrayLike<number>;
  action?: ArrayLike<number>;
  qpos?: ArrayLike<number>;
};

export type DecodedRingFrame = {
  time: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  upright: number;
  height: number;
  leftEffort: number;
  rightEffort: number;
  leftSlip: boolean;
  rightSlip: boolean;
  shoveActive: boolean;
  flags: number;
  steps: number;
  goalX: number | null;
  nq: number;
  obs: Float32Array;
  action: Float32Array;
  qpos: Float32Array;
};

/** True when SharedArrayBuffer + Atomics can be shared between main thread and workers. */
export function isSharedArrayBufferAvailable(): boolean {
  if (typeof SharedArrayBuffer === "undefined" || typeof Atomics === "undefined") return false;
  if (typeof globalThis.crossOriginIsolated === "boolean") return globalThis.crossOriginIsolated;
  return false;
}

export function ringByteLength(capacity = RING_CAPACITY, stride = RING_SLOT_FLOATS): number {
  return CTRL_BYTES + capacity * stride * 4;
}

/** Allocate the ring backing buffer (SharedArrayBuffer when isolated, ArrayBuffer otherwise). */
export function allocateRingBuffer(
  capacity = RING_CAPACITY,
  forceNonShared = false,
): { buffer: ArrayBufferLike; shared: boolean; capacity: number } {
  const bytes = ringByteLength(capacity);
  const shared = !forceNonShared && isSharedArrayBufferAvailable();
  const buffer: ArrayBufferLike = shared ? new SharedArrayBuffer(bytes) : new ArrayBuffer(bytes);
  const ctrl = new Int32Array(buffer, 0, CTRL_INT32_COUNT);
  ctrl[CTRL_WRITE_SEQ] = 0;
  ctrl[CTRL_READ_SEQ] = 0;
  ctrl[CTRL_CAPACITY] = capacity;
  ctrl[CTRL_STRIDE] = RING_SLOT_FLOATS;
  return { buffer, shared, capacity };
}

function writeIntoSlot(slot: Float32Array, f: RingFrameInput): void {
  slot[META_TIME] = f.time;
  slot[META_X] = f.x;
  slot[META_Y] = f.y;
  slot[META_Z] = f.z;
  slot[META_VX] = f.vx;
  slot[META_UPRIGHT] = f.upright;
  slot[META_HEIGHT] = f.height;
  slot[META_EFFORT_L] = f.leftEffort;
  slot[META_EFFORT_R] = f.rightEffort;
  slot[META_SLIP_L] = f.leftSlip ? 1 : 0;
  slot[META_SLIP_R] = f.rightSlip ? 1 : 0;
  slot[META_SHOVE] = f.shoveActive ? 1 : 0;
  slot[META_FLAGS] = f.flags;
  slot[META_STEPS] = f.steps;
  slot[META_GOAL_X] = f.goalX === null ? Number.NaN : f.goalX;

  const nq = f.qpos ? Math.min(RING_QPOS_MAX, f.qpos.length) : 0;
  slot[META_NQ] = nq;

  if (f.obs) {
    const n = Math.min(RING_OBS_SIZE, f.obs.length);
    for (let i = 0; i < n; i++) slot[OBS_OFFSET + i] = f.obs[i];
  }
  if (f.action) {
    const n = Math.min(RING_ACT_SIZE, f.action.length);
    for (let i = 0; i < n; i++) slot[ACT_OFFSET + i] = f.action[i];
  }
  for (let i = 0; i < nq; i++) slot[QPOS_OFFSET + i] = f.qpos![i];
}

export function decodeSlot(slot: Float32Array): DecodedRingFrame {
  const nq = Math.max(0, Math.min(RING_QPOS_MAX, Math.round(slot[META_NQ])));
  const gx = slot[META_GOAL_X];
  return {
    time: slot[META_TIME],
    x: slot[META_X],
    y: slot[META_Y],
    z: slot[META_Z],
    vx: slot[META_VX],
    upright: slot[META_UPRIGHT],
    height: slot[META_HEIGHT],
    leftEffort: slot[META_EFFORT_L],
    rightEffort: slot[META_EFFORT_R],
    leftSlip: slot[META_SLIP_L] > 0.5,
    rightSlip: slot[META_SLIP_R] > 0.5,
    shoveActive: slot[META_SHOVE] > 0.5,
    flags: Math.round(slot[META_FLAGS]),
    steps: Math.round(slot[META_STEPS]),
    goalX: Number.isNaN(gx) ? null : gx,
    nq,
    obs: slot.subarray(OBS_OFFSET, OBS_OFFSET + RING_OBS_SIZE),
    action: slot.subarray(ACT_OFFSET, ACT_OFFSET + RING_ACT_SIZE),
    qpos: slot.subarray(QPOS_OFFSET, QPOS_OFFSET + nq),
  };
}

/** Producer side (runs inside the Web Worker). */
export class ObservationRingWriter {
  readonly shared: boolean;
  private readonly ctrl: Int32Array;
  private readonly data: Float32Array;
  private readonly capacity: number;
  private readonly stride: number;
  private localSeq = 0;

  constructor(buffer?: ArrayBufferLike, shared?: boolean) {
    const isShared =
      shared ?? (typeof SharedArrayBuffer !== "undefined" && buffer instanceof SharedArrayBuffer);
    const backing = buffer ?? allocateRingBuffer(RING_CAPACITY, true).buffer;
    this.shared = isShared;
    this.ctrl = new Int32Array(backing, 0, CTRL_INT32_COUNT);
    this.capacity = this.ctrl[CTRL_CAPACITY] || RING_CAPACITY;
    this.stride = this.ctrl[CTRL_STRIDE] || RING_SLOT_FLOATS;
    this.data = new Float32Array(backing, CTRL_BYTES, this.capacity * this.stride);
    this.localSeq = this.shared ? Atomics.load(this.ctrl, CTRL_WRITE_SEQ) : this.ctrl[CTRL_WRITE_SEQ];
  }

  /**
   * Push one frame into the ring buffer.
   * Returns null in SharedArrayBuffer mode (consumer reads directly via Atomics),
   * or a compact transferable Float32Array copy in non-shared fallback mode.
   */
  push(frame: RingFrameInput): Float32Array | null {
    const idx = this.localSeq % this.capacity;
    const off = idx * this.stride;
    const slot = this.data.subarray(off, off + this.stride);
    writeIntoSlot(slot, frame);
    this.localSeq++;
    if (this.shared) {
      Atomics.store(this.ctrl, CTRL_WRITE_SEQ, this.localSeq);
      return null;
    }
    this.ctrl[CTRL_WRITE_SEQ] = this.localSeq;
    return slot.slice();
  }

  resetCursor() {
    if (this.shared) {
      const seq = Atomics.load(this.ctrl, CTRL_WRITE_SEQ);
      Atomics.store(this.ctrl, CTRL_READ_SEQ, seq);
      this.localSeq = seq;
    } else {
      this.ctrl[CTRL_READ_SEQ] = this.ctrl[CTRL_WRITE_SEQ];
      this.localSeq = this.ctrl[CTRL_WRITE_SEQ];
    }
  }
}

/** Consumer side (runs on the UI thread). */
export class ObservationRingReader {
  readonly shared: boolean;
  readonly buffer: ArrayBufferLike;
  private readonly ctrl: Int32Array;
  private readonly data: Float32Array;
  private readonly capacity: number;
  private readonly stride: number;
  private localReadSeq = 0;
  private hasLatest = false;
  private readonly lastSlot = new Float32Array(RING_SLOT_FLOATS);

  constructor(buffer: ArrayBufferLike, shared: boolean) {
    this.shared = shared;
    this.buffer = buffer;
    this.ctrl = new Int32Array(buffer, 0, CTRL_INT32_COUNT);
    this.capacity = this.ctrl[CTRL_CAPACITY] || RING_CAPACITY;
    this.stride = this.ctrl[CTRL_STRIDE] || RING_SLOT_FLOATS;
    this.data = new Float32Array(buffer, CTRL_BYTES, this.capacity * this.stride);
  }

  /** Push a non-shared fallback slot received via postMessage into the local ring. */
  pushFallback(slotData: Float32Array) {
    const seq = this.ctrl[CTRL_WRITE_SEQ];
    const idx = seq % this.capacity;
    const off = idx * this.stride;
    this.data.set(slotData.subarray(0, this.stride), off);
    this.ctrl[CTRL_WRITE_SEQ] = seq + 1;
  }

  /** Drain all unread slots in order; returns count drained. */
  drain(onFrame: (frame: DecodedRingFrame, seq: number) => void): number {
    const writeSeq = this.shared ? Atomics.load(this.ctrl, CTRL_WRITE_SEQ) : this.ctrl[CTRL_WRITE_SEQ];
    if (writeSeq <= this.localReadSeq) return 0;
    const startSeq = Math.max(this.localReadSeq, writeSeq - this.capacity);
    let count = 0;
    for (let seq = startSeq; seq < writeSeq; seq++) {
      const idx = seq % this.capacity;
      const off = idx * this.stride;
      const slot = this.data.subarray(off, off + this.stride);
      this.lastSlot.set(slot);
      this.hasLatest = true;
      onFrame(decodeSlot(this.lastSlot), seq);
      count++;
    }
    this.localReadSeq = writeSeq;
    if (this.shared) Atomics.store(this.ctrl, CTRL_READ_SEQ, writeSeq);
    else this.ctrl[CTRL_READ_SEQ] = writeSeq;
    return count;
  }

  /** Return the most recent frame received/drained so far (or null before first step). */
  latest(): DecodedRingFrame | null {
    const writeSeq = this.shared ? Atomics.load(this.ctrl, CTRL_WRITE_SEQ) : this.ctrl[CTRL_WRITE_SEQ];
    if (writeSeq > 0) {
      const idx = (writeSeq - 1) % this.capacity;
      const off = idx * this.stride;
      this.lastSlot.set(this.data.subarray(off, off + this.stride));
      this.hasLatest = true;
    }
    return this.hasLatest ? decodeSlot(this.lastSlot) : null;
  }

  clear() {
    this.hasLatest = false;
    this.lastSlot.fill(0);
    if (this.shared) {
      this.localReadSeq = Atomics.load(this.ctrl, CTRL_WRITE_SEQ);
      Atomics.store(this.ctrl, CTRL_READ_SEQ, this.localReadSeq);
    } else {
      this.localReadSeq = this.ctrl[CTRL_WRITE_SEQ];
      this.ctrl[CTRL_READ_SEQ] = this.localReadSeq;
    }
  }
}
