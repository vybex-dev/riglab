// Room safety, step 1: what the person asked for, as plain numbers.
//
// A sentence ("a 6 by 8 m room with 2 tables, 5 chairs and 4 people") becomes a RoomSpec:
// the room size, how many of each kind of furniture, how many people (total or per floor, max 8 per floor),
// up to 3 floors (each elevated floor up to 6 m above the one below), and the robot's visit route.
// The AI (or the rule-based reader below) never decides WHERE anything goes; roomLayout.ts does.
// Pure code: no DOM, no physics, so it also runs under Node for the checks in tools/room_check.mjs.

import type { MapPlan } from "./roomMap.ts";

export const FURNITURE = ["table", "chair", "sofa", "shelf", "plant", "box"] as const;
export type FurnitureKind = (typeof FURNITURE)[number];
export type Counts = Record<FurnitureKind, number>;

export type FloorIndex = 0 | 1 | 2;

/** An elevated floor above the ground floor, reached by stairs or a ramp. */
export type FloorSpec = {
  /** Elevation above the ground floor (m). */
  height_m: number;
  link: "stairs" | "ramp";
  /** Optional custom slab width (m, along room width) and length (m, along room length). */
  width_m?: number | null;
  length_m?: number | null;
};

export type RoomSpec = {
  /** The two room sides in metres. roomLayout.ts puts the longer one along the walking direction. */
  size_a_m: number;
  size_b_m: number;
  counts: Counts;
  /** Optional per-floor furniture counts [ground, 2nd, 3rd]; null = split total `counts` across floors. */
  countsByFloor: [Partial<Counts>, Partial<Counts>, Partial<Counts>] | null;
  /** Total people requested across all active floors. */
  people: number;
  /** Optional per-floor people counts [ground, 2nd, 3rd]; null = not fixed (distribute variably, max 8 per floor). */
  peopleByFloor: [number | null, number | null, number | null];
  /** Elevated floors above ground: [] = 1 floor, [f1] = 2 floors, [f1, f2] = 3 floors. */
  floors: FloorSpec[];
  /** Sequence of floor indices the robot visits from start to goal (starts at 0). */
  route: FloorIndex[];
  note: string;
  /** Add inside walls to a plain one-floor room. */
  walls?: boolean;
  /** A room read from an uploaded picture; replaces size, furniture and floors. */
  map?: MapPlan;
};

export const ROOM_LIMITS = {
  sizeMin: 3,
  sizeMax: 24,
  perKind: 12,
  furnitureTotal: 36,
  peoplePerFloor: 8,
  defaultA: 6,
  defaultB: 8,
  defaultMultiA: 8,
  defaultMultiB: 10,
} as const;

/** Each elevated floor rises 0.2 to 6.0 m above the floor below it; default 2.1 m gives headroom underneath. */
export const FLOOR_LIMITS = {
  heightMin: 0.2,
  gapMax: 6.0,
  defaultHeight: 2.1,
} as const;

export const EXAMPLE_SENTENCE = "a 6 by 8 m room with 2 tables, 5 chairs and 4 people";

/** What the Worker's /room route sends back. null = the sentence did not say. */
export type RoomAnswer = {
  room_width_m: number | null;
  room_depth_m: number | null;
  table: number | null;
  chair: number | null;
  sofa: number | null;
  shelf: number | null;
  plant: number | null;
  box: number | null;
  people: number | null;
  people_floor1: number | null;
  people_floor2: number | null;
  people_floor3: number | null;
  /** true/false when the sentence says there is (or is not) a second floor, null when it does not say. */
  second_floor: boolean | null;
  third_floor: boolean | null;
  floor_height_m: number | null;
  floor2_height_m: number | null;
  floor3_height_m: number | null;
  floor2_width_m: number | null;
  floor3_width_m: number | null;
  link: "stairs" | "ramp" | null;
  route: number[] | null;
  note: string | null;
};

export type SpecResult = { spec: RoomSpec; changes: string[] };

const emptyCounts = (): Counts => ({ table: 0, chair: 0, sofa: 0, shelf: 0, plant: 0, box: 0 });
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const round2 = (n: number) => Math.round(n * 100) / 100;

export type RawFloorInput = { height_m?: unknown; link?: unknown; width_m?: unknown; length_m?: unknown };

/** Clamp every number to what the room builder supports, and say what was changed. */
export function cleanRoomSpec(raw: {
  a?: unknown;
  b?: unknown;
  counts?: Partial<Record<FurnitureKind, unknown>>;
  counts_by_floor?: Partial<Record<FurnitureKind, unknown>>[];
  people?: unknown;
  people_by_floor?: (number | null | undefined)[];
  second_floor?: unknown;
  third_floor?: unknown;
  floor_height_m?: unknown;
  floor_heights_m?: (number | null | undefined)[];
  floor_widths_m?: (number | null | undefined)[];
  floor_lengths_m?: (number | null | undefined)[];
  floors?: RawFloorInput[];
  link?: unknown;
  route?: unknown;
  note?: unknown;
}): SpecResult {
  const L = ROOM_LIMITS;
  const changes: string[] = [];

  // Determine elevated floors first so defaults for room size & people cap know how many floors exist.
  const linkRaw = raw.link === "stairs" || raw.link === "ramp" ? raw.link : null;
  const hSingle = num(raw.floor_height_m);
  const rawHeights = raw.floor_heights_m ?? [];
  const hasThird = raw.third_floor === true || (Array.isArray(raw.floors) && raw.floors.length >= 2) || num(rawHeights[1]) !== null;
  const hasSecond =
    hasThird ||
    raw.second_floor === true ||
    (Array.isArray(raw.floors) && raw.floors.length >= 1) ||
    (raw.second_floor !== false && (linkRaw !== null || (hSingle !== null && hSingle > 0) || num(rawHeights[0]) !== null));

  const targetFloorCount = hasThird ? 2 : hasSecond ? 1 : 0; // number of elevated floors above ground
  const floors: FloorSpec[] = [];
  if (targetFloorCount > 0) {
    let defaultLinkUsed = false;
    let prevZ = 0;
    for (let idx = 0; idx < targetFloorCount; idx++) {
      const fIn = raw.floors?.[idx];
      const fLink = fIn?.link === "stairs" || fIn?.link === "ramp" ? fIn.link : linkRaw;
      if (!fLink && !defaultLinkUsed) {
        changes.push("No stairs or ramp given: using stairs");
        defaultLinkUsed = true;
      }
      const givenH = num(fIn?.height_m) ?? num(rawHeights[idx]) ?? (idx === 0 ? hSingle : null);
      let gap: number;
      if (givenH === null || givenH <= 0) {
        gap = FLOOR_LIMITS.defaultHeight;
        changes.push(`${idx === 0 ? "Second" : "Third"} floor height not given: using ${round2(prevZ + gap)} m (${gap} m above ${idx === 0 ? "ground" : "2nd floor"})`);
      } else {
        // Interpret givenH as elevation above ground if > prevZ + 0.1, or as floor-to-floor if idx > 0 and givenH <= prevZ
        const desiredGap = idx > 0 && givenH > prevZ + 0.05 ? givenH - prevZ : givenH;
        gap = Math.min(FLOOR_LIMITS.gapMax, Math.max(FLOOR_LIMITS.heightMin, round2(desiredGap)));
        if (Math.abs(gap - round2(desiredGap)) > 1e-6) {
          changes.push(`${idx === 0 ? "Second" : "Third"} floor step ${round2(desiredGap)} m is outside ${FLOOR_LIMITS.heightMin} to ${FLOOR_LIMITS.gapMax} m: using ${gap} m`);
        }
      }
      prevZ = round2(prevZ + gap);
      const givenW = num(fIn?.width_m) ?? num(raw.floor_widths_m?.[idx]);
      const givenL = num(fIn?.length_m) ?? num(raw.floor_lengths_m?.[idx]);
      floors.push({
        height_m: prevZ,
        link: fLink ?? "stairs",
        width_m: givenW !== null && givenW > 0 ? round2(givenW) : null,
        length_m: givenL !== null && givenL > 0 ? round2(givenL) : null,
      });
    }
  }

  const totalFloors = floors.length + 1;
  const tall = floors.some((f) => f.height_m > 1.5);
  const defA = floors.length > 0 || tall ? L.defaultMultiA : L.defaultA;
  const defB = floors.length > 0 || tall ? L.defaultMultiB : L.defaultB;

  const side = (v: unknown, fallback: number, label: string) => {
    const n = num(v);
    if (n === null) {
      changes.push(`${label} not given: using ${fallback} m`);
      return fallback;
    }
    const c = Math.min(L.sizeMax, Math.max(L.sizeMin, Math.round(n * 10) / 10));
    if (c !== n) changes.push(`${label} ${n} m is outside ${L.sizeMin} to ${L.sizeMax} m: using ${c} m`);
    return c;
  };
  const size_a_m = side(raw.a, defA, "Room side 1");
  const size_b_m = side(raw.b, defB, "Room side 2");

  const counts = emptyCounts();
  let countsByFloor: [Partial<Counts>, Partial<Counts>, Partial<Counts>] | null = null;
  if (Array.isArray(raw.counts_by_floor) && raw.counts_by_floor.some((c) => c && Object.values(c).some((v) => num(v) !== null && (num(v) ?? 0) > 0))) {
    countsByFloor = [{}, {}, {}];
    for (let f = 0; f < totalFloors && f < 3; f++) {
      const cRaw = raw.counts_by_floor[f] ?? {};
      for (const k of FURNITURE) {
        const n = num(cRaw[k]);
        if (n !== null && n > 0) {
          const val = Math.round(n);
          countsByFloor[f][k] = val;
          counts[k] += val;
        }
      }
    }
    for (const k of FURNITURE) {
      if (counts[k] > L.perKind) {
        changes.push(`${counts[k]} ${k}s is more than ${L.perKind}: using ${L.perKind}`);
        counts[k] = L.perKind;
      }
    }
  } else {
    for (const k of FURNITURE) {
      const n = num(raw.counts?.[k]);
      if (n === null || n <= 0) continue;
      const c = Math.min(L.perKind, Math.round(n));
      if (c !== Math.round(n)) changes.push(`${Math.round(n)} ${k}s is more than ${L.perKind}: using ${c}`);
      counts[k] = c;
    }
  }
  let totalFurn = FURNITURE.reduce((s, k) => s + counts[k], 0);
  if (totalFurn > L.furnitureTotal) {
    while (totalFurn > L.furnitureTotal) {
      const biggest = FURNITURE.reduce((a, k) => (counts[k] > counts[a] ? k : a), FURNITURE[0]);
      counts[biggest]--;
      totalFurn--;
    }
    countsByFloor = null;
    changes.push(`More than ${L.furnitureTotal} pieces of furniture: reduced to ${L.furnitureTotal}`);
  }

  // People: max 8 PER FLOOR, not combined!
  const byFloor: [number | null, number | null, number | null] = [null, null, null];
  const rawPF = raw.people_by_floor ?? [];
  let hasExplicitPerFloor = false;
  for (let f = 0; f < 3; f++) {
    const v = num(rawPF[f]);
    if (v === null) continue;
    if (f >= totalFloors) {
      if (v > 0) changes.push(`Floor ${f + 1} does not exist in this room: ignored its ${Math.round(v)} people`);
      continue;
    }
    hasExplicitPerFloor = true;
    const clamped = Math.min(L.peoplePerFloor, Math.max(0, Math.round(v)));
    if (clamped !== Math.round(v)) changes.push(`${Math.round(v)} people on floor ${f + 1} is more than ${L.peoplePerFloor}: using ${clamped}`);
    byFloor[f] = clamped;
  }

  const maxCombined = totalFloors * L.peoplePerFloor;
  let people = 0;
  const pRaw = num(raw.people);
  if (hasExplicitPerFloor) {
    const fixedSum = byFloor.reduce<number>((s, v) => s + (v ?? 0), 0);
    if (pRaw !== null && Math.round(pRaw) > fixedSum) {
      const extraMax = maxCombined - fixedSum;
      const extra = Math.min(extraMax, Math.round(pRaw) - fixedSum);
      people = fixedSum + extra;
      if (Math.round(pRaw) - fixedSum > extraMax) changes.push(`Total people capped at ${maxCombined} (${L.peoplePerFloor} max per floor): using ${people}`);
    } else {
      people = fixedSum;
    }
  } else if (pRaw !== null && pRaw >= 0) {
    const r = Math.round(pRaw);
    people = Math.min(maxCombined, r);
    if (people !== r) {
      changes.push(
        totalFloors > 1
          ? `${r} people is more than ${maxCombined} (${L.peoplePerFloor} max per floor across ${totalFloors} floors): using ${people}`
          : `${r} people is more than ${L.peoplePerFloor}: using ${people}`,
      );
    }
    if (people === 0) byFloor.fill(0);
  }

  // Robot visit route across floors (must start at 0 and stay within 0..totalFloors-1).
  const maxFloor = (totalFloors - 1) as FloorIndex;
  let route: FloorIndex[] = [];
  if (Array.isArray(raw.route)) {
    for (const r of raw.route) {
      const n = num(r);
      if (n === null) continue;
      const fi = Math.max(0, Math.min(maxFloor, Math.round(n))) as FloorIndex;
      if (route.length === 0 || route[route.length - 1] !== fi) route.push(fi);
    }
  }
  if (route.length === 0) {
    route = totalFloors === 1 ? [0] : totalFloors === 2 ? [0, 1] : [0, 1, 2];
  } else if (route[0] !== 0) {
    route.unshift(0);
  }
  // Ensure every requested elevated floor is reachable / valid
  if (totalFloors === 1) route = [0];

  // Stripping control characters from user text is the point of this regex.
  // oxlint-disable-next-line no-control-regex
  const note = typeof raw.note === "string" ? raw.note.replace(/[\u0000-\u001f<>]/g, " ").slice(0, 120) : "";
  return {
    spec: { size_a_m, size_b_m, counts, countsByFloor, people, peopleByFloor: byFloor, floors, route, note },
    changes,
  };
}

/** The Worker's answer -> a spec. Same clamping as the rule-based reader. */
export function specFromAnswer(answer: Partial<RoomAnswer> | null | undefined): SpecResult {
  const a = answer ?? {};
  return cleanRoomSpec({
    a: a.room_width_m,
    b: a.room_depth_m,
    counts: { table: a.table, chair: a.chair, sofa: a.sofa, shelf: a.shelf, plant: a.plant, box: a.box },
    people: a.people,
    people_by_floor: [a.people_floor1, a.people_floor2, a.people_floor3],
    second_floor: a.second_floor,
    third_floor: a.third_floor,
    floor_height_m: a.floor_height_m,
    floor_heights_m: [a.floor2_height_m ?? a.floor_height_m, a.floor3_height_m],
    floor_widths_m: [a.floor2_width_m, a.floor3_width_m],
    link: a.link,
    route: a.route,
    note: a.note,
  });
}

// ---------------------------------------------------------------- rule-based reader (the fallback)

const NUMBER_WORDS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20, couple: 2, pair: 2, few: 3, several: 4, some: 3,
};
const VAGUE = new Set(["couple", "pair", "few", "several", "some"]);

const NOUNS: Record<FurnitureKind | "people", string> = {
  table: "tables?|desks?",
  chair: "chairs?|stools?|armchairs?",
  sofa: "sofas?|couch(?:es)?|settees?",
  shelf: "shel(?:f|ves)|bookcases?|bookshel(?:f|ves)|cabinets?|wardrobes?",
  plant: "plants?|pots?|trees?",
  box: "box(?:es)?|crates?|cartons?|cubes?",
  people: "people|persons?|humans?|pedestrians?|walkers?|men|women|kids?|children|students|guests|visitors|adults|workers|passers-by",
};

type FloorToken = "ground" | "first" | "second" | "third";

function buildFloorMap(t: string, has3: boolean): Record<FloorToken, FloorIndex> {
  const hasGround = /\b(?:ground|downstairs|bottom)\b/.test(t);
  const hasFirst = /\b(?:1st|first)\s*(?:floor|level|storey|story)?\b/.test(t);
  const hasSecond = /\b(?:2nd|second)\s*(?:floor|level|storey|story)?\b/.test(t);
  if (has3) {
    if (hasGround && hasFirst && !hasSecond) return { ground: 0, first: 1, second: 1, third: 2 };
    if (hasGround) return { ground: 0, first: 1, second: 1, third: 2 };
    return { ground: 0, first: 0, second: 1, third: 2 };
  }
  if (hasGround && hasFirst && !hasSecond) return { ground: 0, first: 1, second: 1, third: 1 };
  return { ground: 0, first: 0, second: 1, third: 1 };
}

function tokenToFloorToken(w: string): FloorToken | null {
  if (/^(?:ground|downstairs|bottom)$/.test(w)) return "ground";
  if (/^(?:1st|first)$/.test(w)) return "first";
  if (/^(?:2nd|second)$/.test(w)) return "second";
  if (/^(?:3rd|third)$/.test(w)) return "third";
  return null;
}

/** Read the sentence with plain rules. Used when the Worker is unreachable or gives nothing usable. */
export function parseRoomSentence(text: string): SpecResult {
  const t =
    " " +
    text
      .toLowerCase()
      .replace(/[\u00d7]/g, "x")
      .replace(/\s+/g, " ")
      .replace(/\ba (few|couple|pair)\b(?: of)?/g, "$1") +
    " ";
  const changes: string[] = [];

  // --- room size: "6 by 8 m", "6m x 8m", "20 x 30 feet", "30 square metres"
  let a: number | null = null;
  let b: number | null = null;
  const dims = t.match(/(\d+(?:\.\d+)?)\s*(?:m|meters?|metres?|ft|feet)?\s*(?:by|x|\*)\s*(\d+(?:\.\d+)?)\s*(m|meters?|metres?|ft|feet)?/);
  if (dims) {
    let u = Number(dims[1]);
    let v = Number(dims[2]);
    if (dims[3] && /^(ft|feet)$/.test(dims[3])) {
      u = Math.round(u * 0.3048 * 10) / 10;
      v = Math.round(v * 0.3048 * 10) / 10;
      changes.push(`Read feet: ${dims[1]} by ${dims[2]} ft is ${u} by ${v} m`);
    }
    a = u;
    b = v;
  } else {
    const area = t.match(/(\d+(?:\.\d+)?)\s*(?:m2|m\u00b2|sq(?:uare)?\.?\s*(?:m|meters?|metres?))/);
    if (area) {
      const s = Number(area[1]);
      a = Math.round(Math.sqrt((s * 3) / 4) * 10) / 10;
      b = Math.round(Math.sqrt((s * 4) / 3) * 10) / 10;
      changes.push(`Read ${s} square metres as a 3:4 room, ${a} by ${b} m`);
    }
  }

  // --- floors: 1, 2, or 3 floors
  const hasThirdFloor =
    /\b(?:third|3rd)\b(?:\s+floor|\s+level|\s+storey|\s+story)?|\b(?:three|3)[- ](?:floors?|storeys?|stories|levels?)\b/.test(t) &&
    !/\b(?:no|without)\s+(?:a\s+)?(?:third|3rd)\s+floor\b/.test(t);
  const hasSecondFloor =
    hasThirdFloor ||
    /\b(?:second|2nd|upper|top|upstairs)\b(?:\s*(?:floor|level|storey|story))?|\bmezzanine\b|\b(?:two|2)[- ](?:floors?|storeys?|stories|levels?)\b|\bloft\b/.test(t);
  const noFloor = !hasThirdFloor && /\b(?:no|without)\s+(?:a\s+)?(?:second|2nd|upper)\s+floor\b/.test(t);
  const implied = /\b(?:ramp|stairs?|staircase)\b/.test(t);
  const wayUp = t.match(/\b(ramp|slope|incline|inclined|stairs?|staircase|steps)\b/);
  const link = wayUp ? (/^(ramp|slope|incline|inclined)$/.test(wayUp[1]) ? "ramp" : "stairs") : null;

  // --- floor heights: per-floor ("2nd floor 2.5 m up, 3rd floor 5 m up") or single ("3 m up", "floor height 4 m")
  let floor2H: number | null = null;
  let floor3H: number | null = null;
  const fHeightRe = /\b(second|2nd|third|3rd)\s*(?:floor|level|storey|story)?\s+(?:is\s+|at\s+)?(\d+(?:\.\d+)?)\s*(m|meters?|metres?|cm|centimet(?:er|re)s?)\s*(?:up|high|above|tall|higher)?\b/g;
  for (const m of t.matchAll(fHeightRe)) {
    const val = /^c/.test(m[3]) ? Number(m[2]) / 100 : Number(m[2]);
    const ft = tokenToFloorToken(m[1]);
    if (ft === "second") floor2H = val;
    else if (ft === "third") floor3H = val;
  }
  if (floor2H === null && floor3H === null && (hasSecondFloor || implied)) {
    const up =
      t.match(/(\d+(?:\.\d+)?)\s*(m|meters?|metres?|cm|centimet(?:er|re)s?)\s*(?:up|high|above|tall|higher)\b/) ??
      t.match(/(?:raised|elevated|floor\s+height|height)\s+(?:by|of|is|=)?\s*(\d+(?:\.\d+)?)\s*(m|meters?|metres?|cm|centimet(?:er|re)s?)\b/);
    if (up) {
      const val = /^c/.test(up[2]) ? Number(up[1]) / 100 : Number(up[1]);
      if (hasThirdFloor && /\b(?:each|every|per)\s+floor\b|\bfloor\s+height\b/.test(t)) {
        floor2H = val;
        floor3H = val * 2;
      } else if (hasThirdFloor && /\b(?:3rd|third|top)\b/.test(t.slice(Math.max(0, (up.index ?? 0) - 25), up.index ?? 0))) {
        floor3H = val;
        floor2H = round2(val / 2);
      } else {
        floor2H = val;
        if (hasThirdFloor) floor3H = val * 2;
      }
    }
  }

  // --- floor widths / sizes: "2nd floor width 4 m", "2nd floor 4 m wide", "3rd floor 8 by 4 m", "floors width 4 m"
  const floorWidths: [number | null, number | null] = [null, null];
  const floorLengths: [number | null, number | null] = [null, null];
  const fWidthRe1 = /\b(second|2nd|third|3rd)\s*(?:floor|level|storey|story)?\s+(?:is\s+|has\s+|with\s+)?(?:width\s*(?:of|is|=)?\s*)?(\d+(?:\.\d+)?)\s*(?:m|meters?|metres?)\s*wide\b/g;
  const fWidthRe2 = /\b(?:width\s+(?:of\s+)?(?:the\s+)?(second|2nd|third|3rd)\s*(?:floor|level|storey|story)?|(second|2nd|third|3rd)\s*(?:floor|level|storey|story)?\s+width)\s*(?:is|of|=|:)?\s*(\d+(?:\.\d+)?)\s*(?:m|meters?|metres?)\b/g;
  const fSizeRe = /\b(second|2nd|third|3rd)\s*(?:floor|level|storey|story)?\s+(?:is\s+|of\s+|size\s+)?(\d+(?:\.\d+)?)\s*(?:m|meters?|metres?)?\s*(?:by|x|\*)\s*(\d+(?:\.\d+)?)\s*(?:m|meters?|metres?)\b/g;
  for (const m of t.matchAll(fWidthRe1)) {
    const val = Number(m[2]);
    if (m[1] === "second" || m[1] === "2nd") floorWidths[0] = val;
    else floorWidths[1] = val;
  }
  for (const m of t.matchAll(fWidthRe2)) {
    const tok = m[1] || m[2];
    const val = Number(m[3]);
    if (tok === "second" || tok === "2nd") floorWidths[0] = val;
    else floorWidths[1] = val;
  }
  for (const m of t.matchAll(fSizeRe)) {
    const u = Number(m[2]);
    const v = Number(m[3]);
    const len = Math.max(u, v);
    const wid = Math.min(u, v);
    if (m[1] === "second" || m[1] === "2nd") {
      floorLengths[0] = len;
      floorWidths[0] = wid;
    } else {
      floorLengths[1] = len;
      floorWidths[1] = wid;
    }
  }
  const allFloorsWide = t.match(/\b(?:both|all|upper)?\s*floors?\s+(?:width\s*(?:of|is|=)?\s*)?(\d+(?:\.\d+)?)\s*(?:m|meters?|metres?)\s*wide\b|\bfloor\s+width\s*(?:is|of|=)?\s*(\d+(?:\.\d+)?)\s*(?:m|meters?|metres?)\b/);
  if (allFloorsWide) {
    const val = Number(allFloorsWide[1] || allFloorsWide[2]);
    if (floorWidths[0] === null) floorWidths[0] = val;
    if (hasThirdFloor && floorWidths[1] === null) floorWidths[1] = val;
  }

  // --- clause-aware furniture & people counts
  // Splits by sentence & comma while tracking which floor a clause describes (e.g. "..., 2nd floor connected by stairs having 2 people and 2 table, 3rd floor ...").
  const found: Partial<Record<FurnitureKind | "people", number>> = {};
  const countsByFloor: [Partial<Counts>, Partial<Counts>, Partial<Counts>] = [{}, {}, {}];
  let sawPerFloorFurniture = false;

  const pf: [number | null, number | null, number | null] = [null, null, null];
  const pNouns = NOUNS.people;
  const numPat = `(\\d+|${Object.keys(NUMBER_WORDS).join("|")})`;
  const flPat = `(ground|downstairs|bottom|1st|first|2nd|second|3rd|third)(?:\\s*(?:floor|level|storey|story))?`;
  const sentences = t.split(/[.;!?\n]+/);

  const hasAnyPeopleWord = new RegExp(`\\b(?:${pNouns})\\b`).test(t);
  const reFloorFirst = new RegExp(`\\bon\\s+(?:the\\s+)?${flPat}\\s+(?:put|place|add|have|has|with|are|there\\s+are)?\\s*${numPat}(?:\\s+(?:of\\s+)?(?:[a-z-]+\\s+){0,2}?(?:${pNouns}))?\\b`, "g");
  const rePeopleFirst = new RegExp(`\\b${numPat}\\s+(?:of\\s+)?(?:[a-z-]+\\s+){0,2}?(?:${pNouns})\\s+(?:on|at|in)\\s+(?:the\\s+)?${flPat}\\b`, "g");

  // Track explicit per-floor mentions first ("on first floor put 3 people..." or "3 people on 2nd floor")
  for (const sent of sentences) {
    const sentMap = buildFloorMap(sent, hasThirdFloor);
    const usedSpans: [number, number][] = [];
    const addSpan = (i: number, len: number) => usedSpans.push([i, i + len]);
    const inUsed = (i: number) => usedSpans.some(([a0, b0]) => i >= a0 && i < b0);

    for (const m of sent.matchAll(reFloorFirst)) {
      const hasNounHere = new RegExp(`\\b(?:${pNouns})\\b`).test(m[0]);
      if (!hasNounHere && !hasAnyPeopleWord) continue;
      const ft = tokenToFloorToken(m[1]);
      const word = m[2];
      const n = /^\d+$/.test(word) ? Number(word) : NUMBER_WORDS[word];
      if (ft && Number.isFinite(n)) {
        const fi = sentMap[ft];
        pf[fi] = (pf[fi] ?? 0) + n;
        addSpan(m.index ?? 0, m[0].length);
      }
    }
    for (const m of sent.matchAll(rePeopleFirst)) {
      const idx = m.index ?? 0;
      if (inUsed(idx)) continue;
      const ft = tokenToFloorToken(m[2]);
      const word = m[1];
      const n = /^\d+$/.test(word) ? Number(word) : NUMBER_WORDS[word];
      if (ft && Number.isFinite(n)) {
        const fi = sentMap[ft];
        pf[fi] = (pf[fi] ?? 0) + n;
        addSpan(idx, m[0].length);
      }
    }
  }

  // Also parse clause-by-clause ("..., 2nd floor connected by stairs having 2 people and 2 table, 3rd floor ... having 1 people")
  const explicitPerFloorMode = pf.some((v) => v !== null);
  let totalPeopleUnscoped = 0;
  let sawUnscopedPeople = false;

  for (const sent of sentences) {
    const sentMap = buildFloorMap(sent, hasThirdFloor);
    const isNav = /\b(?:robot|climb|climbs|go|goes|walk|walks|reach|reaches|goal|pathway|route|path|come\s+back|back\s+to|return|visit)\b/.test(sent) && !/\b(?:having|with|put|place)\b/.test(sent);
    if (isNav) continue;
    let activeFloor: FloorIndex = 0;
    const clauses = sent.split(/,/);
    for (const cl of clauses) {
      // Does this clause introduce a specific floor context? (e.g. "2nd floor ...", "on 3rd floor ...", "ground floor ...")
      const flHead = cl.match(/^\s*(?:and\s+)?(?:on\s+)?(?:the\s+)?(ground|downstairs|bottom|1st|first|2nd|second|3rd|third)\s*(?:floor|level|storey|story)\b/) ??
        cl.match(/\b(ground|2nd|second|3rd|third)\s*(?:floor|level|storey|story)\b(?=[^,]*(?:having|with|has|have|put|place))/);
      if (flHead) {
        const ft = tokenToFloorToken(flHead[1]);
        if (ft) activeFloor = sentMap[ft];
      }
      if (activeFloor > 0) sawPerFloorFurniture = true;

      for (const [kind, nouns] of Object.entries(NOUNS) as [FurnitureKind | "people", string][]) {
        if (kind === "people") continue;
        const none = new RegExp(`\\b(?:no|zero|without)\\s+(?:[a-z-]+\\s+){0,1}?(?:${nouns})\\b`);
        if (none.test(cl)) {
          countsByFloor[activeFloor][kind] = 0;
          if (found[kind] === undefined) found[kind] = 0;
          continue;
        }
        const re = new RegExp(`\\b(\\d+|${Object.keys(NUMBER_WORDS).join("|")})\\s+(?:of\\s+)?(?:[a-z-]+\\s+){0,2}?(?:${nouns})\\b`, "g");
        for (const m of cl.matchAll(re)) {
          const word = m[1];
          const n = /^\d+$/.test(word) ? Number(word) : NUMBER_WORDS[word];
          if (VAGUE.has(word)) changes.push(`Read "${word}" as ${n} ${kind}s`);
          found[kind] = (found[kind] ?? 0) + n;
          countsByFloor[activeFloor][kind] = (countsByFloor[activeFloor][kind] ?? 0) + n;
        }
      }

      if (!explicitPerFloorMode) {
        const reTotal = new RegExp(`\\b${numPat}\\s+(?:of\\s+)?(?:[a-z-]+\\s+){0,2}?(?:${pNouns})\\b`, "g");
        for (const m of cl.matchAll(reTotal)) {
          const word = m[1];
          const n = /^\d+$/.test(word) ? Number(word) : NUMBER_WORDS[word];
          if (VAGUE.has(word)) changes.push(`Read "${word}" as ${n} people`);
          totalPeopleUnscoped += n;
          sawUnscopedPeople = true;
          if (flHead) {
            pf[activeFloor] = (pf[activeFloor] ?? 0) + n;
          } else if (activeFloor === 0 && hasSecondFloor) {
            // Remember count on ground if later clauses switch to 2nd/3rd floor!
            pf[0] = (pf[0] ?? 0) + n;
          }
        }
      }
    }
  }

  // Only keep clause-based pf if at least one elevated floor clause also specified people (otherwise e.g. "4 people, 2nd floor" means 4 people total, not 4 fixed on ground!)
  const hasElevatedPeopleClause = pf[1] !== null || pf[2] !== null;
  if (!explicitPerFloorMode && !hasElevatedPeopleClause) {
    pf[0] = null;
  }

  let totalPeople: number | null = null;
  const noPeople = new RegExp(`\\b(?:no|zero|without)\\s+(?:[a-z-]+\\s+){0,1}?(?:${pNouns})\\b`).test(t);
  if (noPeople && pf.every((v) => v === null)) {
    totalPeople = 0;
  } else if (pf.every((v) => v === null) && sawUnscopedPeople) {
    totalPeople = totalPeopleUnscoped;
  }

  // --- robot pathway / route across floors
  const route: FloorIndex[] = [];
  for (const sent of sentences) {
    const isNav = /\b(?:robot|climb|climbs|go|goes|walk|walks|reach|reaches|goal|pathway|route|path|come\s+back|back\s+to|return|visit|directly|then)\b/.test(sent);
    const isOnlyPeople = /\b(?:put|place|having)\b/.test(sent) && !isNav;
    if (!isNav || isOnlyPeople) continue;
    const sentMap = buildFloorMap(sent, hasThirdFloor);
    const reNavFloor = /\b(ground|downstairs|bottom|1st|first|2nd|second|3rd|third)\b/g;
    for (const m of sent.matchAll(reNavFloor)) {
      const before = sent.slice(Math.max(0, (m.index ?? 0) - 25), m.index ?? 0);
      if (new RegExp(`(?:${pNouns})\\s+(?:on|at|in)\\s+(?:the\\s+)?$`).test(before)) continue;
      const ft = tokenToFloorToken(m[1]);
      if (!ft) continue;
      const fi = sentMap[ft];
      if (route.length === 0 || route[route.length - 1] !== fi) route.push(fi);
    }
  }

  const { spec, changes: clamped } = cleanRoomSpec({
    a,
    b,
    counts: found,
    counts_by_floor: sawPerFloorFurniture ? countsByFloor : undefined,
    people: totalPeople,
    people_by_floor: pf,
    second_floor: noFloor ? false : hasSecondFloor || implied ? true : null,
    third_floor: noFloor ? false : hasThirdFloor ? true : null,
    floor_heights_m: [floor2H, floor3H],
    floor_widths_m: floorWidths,
    floor_lengths_m: floorLengths,
    link: hasSecondFloor || implied ? link : null,
    route: route.length ? route : undefined,
    note: "",
  });
  const all = [...changes, ...clamped];
  const anything = FURNITURE.some((k) => spec.counts[k] > 0) || spec.people > 0 || spec.floors.length > 0;
  if (!anything) all.push("I could not find any furniture or people in that sentence, so the room is empty.");
  return { spec, changes: all };
}

export const plural = (k: FurnitureKind) => (k === "shelf" ? "shelves" : k === "box" ? "boxes" : k + "s");

export function describeSpec(s: RoomSpec): string {
  const parts = FURNITURE.filter((k) => s.counts[k] > 0).map((k) => `${s.counts[k]} ${s.counts[k] > 1 ? plural(k) : k}`);
  if (s.peopleByFloor.some((v) => v !== null)) {
    const names = ["ground", "2nd", "3rd"];
    const pfDesc = s.peopleByFloor
      .map((v, i) => (v !== null && i <= s.floors.length ? `${v} on ${names[i]}` : null))
      .filter(Boolean)
      .join(", ");
    parts.push(`people (${pfDesc})`);
  } else if (s.people > 0) {
    parts.push(`${s.people} ${s.people > 1 ? "people" : "person"}`);
  }
  const long = Math.max(s.size_a_m, s.size_b_m);
  const short = Math.min(s.size_a_m, s.size_b_m);
  if (s.floors.length === 1) parts.unshift(`a 2nd floor ${s.floors[0].height_m} m up (${s.floors[0].link})`);
  else if (s.floors.length === 2) parts.unshift(`3 floors (${s.floors[0].height_m} m and ${s.floors[1].height_m} m up, ${s.floors[0].link})`);
  if (s.floors.length > 0) {
    const names = ["ground", "2nd", "3rd"];
    parts.push(`route ${s.route.map((r) => names[r]).join(" -> ")}`);
  }
  return `${short} by ${long} m room` + (parts.length ? " with " + parts.join(", ") : ", empty");
}
