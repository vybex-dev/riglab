// A room as a link: ?room=<base64url JSON>. Everything read back is untrusted and cleaned.
import { decodeJson, encodeJson } from "./shareLink.ts";
import { cleanRoomSpec, type RoomSpec } from "./roomSpec.ts";
import type { MapPlan } from "./roomMap.ts";

export type RoomLink = { spec: RoomSpec; seed: number; careful: boolean; sentence: string };

export function roomQuery({ spec, seed, careful, sentence }: RoomLink): string {
  const { map } = spec;
  const bits = map && new Uint8Array(Math.ceil(map.wall.length / 8));
  map?.wall.forEach((w, i) => w && (bits![i >> 3] |= 1 << (i & 7)));
  const m = map && { kind: map.kind, nx: map.nx, ny: map.ny, start: map.start, goal: map.goal, explore: !!map.explore, bits: btoa(String.fromCharCode(...bits!)) };
  return `?room=${encodeJson({ ...spec, map: m, seed, careful, sentence })}`;
}

export function parseRoomLink(search: string): RoomLink | null {
  const text = new URLSearchParams(search).get("room");
  if (!text) return null;
  try {
    const o = decodeJson(text) as any;
    const floors = Array.isArray(o.floors) ? o.floors.slice(0, 2) : [];
    const { spec } = cleanRoomSpec({
      a: o.size_a_m, b: o.size_b_m, counts: o.counts, counts_by_floor: o.countsByFloor ?? undefined, people: o.people, people_by_floor: o.peopleByFloor,
      floors, second_floor: floors.length > 0, third_floor: floors.length > 1, route: o.route,
    });
    spec.walls = o.walls === true;
    const m = o.map;
    if (m) {
      const int = (v: unknown, lo: number, hi: number) => {
        if (!Number.isInteger(v) || (v as number) < lo || (v as number) > hi) throw new Error("bad map");
        return v as number;
      };
      const nx = int(m.nx, 8, 134);
      const ny = int(m.ny, 8, 134);
      const bits = atob(String(m.bits));
      const wall = Uint8Array.from({ length: nx * ny }, (_, i) => (bits.charCodeAt(i >> 3) >> (i & 7)) & 1);
      spec.map = { kind: m.kind === "maze" ? "maze" : "house", nx, ny, wall, start: int(m.start, 0, nx * ny - 1), goal: int(m.goal, 0, nx * ny - 1), explore: m.explore === true } satisfies MapPlan;
      spec.size_a_m = nx * 0.3;
      spec.size_b_m = ny * 0.3;
    }
    const seed = Number.isInteger(o.seed) ? Math.min(9999, Math.max(1, o.seed)) : 1;
    return { spec, seed, careful: o.careful === true, sentence: String(o.sentence ?? "").slice(0, 500) };
  } catch {
    return null;
  }
}
