// Room safety, step 1: what the person asked for, as plain numbers.
//
// A sentence ("a 6 by 8 m room with 2 tables, 5 chairs and 4 people") becomes a RoomSpec:
// the room size, how many of each kind of furniture, and how many people. Nothing else.
// The AI (or the rule-based reader below) never decides WHERE anything goes; roomLayout.ts does.
// Pure code: no DOM, no physics, so it also runs under Node for the checks in tools/room_check.mjs.

export const FURNITURE = ["table", "chair", "sofa", "shelf", "plant", "box"] as const;
export type FurnitureKind = (typeof FURNITURE)[number];
export type Counts = Record<FurnitureKind, number>;

/** An optional raised second floor, reached by stairs or a ramp (never both). */
export type FloorSpec = {
  /** How far above the ground floor it is (m). */
  height_m: number;
  link: "stairs" | "ramp";
};

export type RoomSpec = {
  /** The two room sides in metres. roomLayout.ts puts the longer one along the walking direction. */
  size_a_m: number;
  size_b_m: number;
  counts: Counts;
  people: number;
  /** null = a single floor. */
  floor: FloorSpec | null;
  note: string;
};

export const ROOM_LIMITS = {
  sizeMin: 3,
  sizeMax: 12,
  perKind: 12,
  furnitureTotal: 24,
  people: 8,
  defaultA: 6,
  defaultB: 8,
} as const;

/** The robot was trained on stairs up to 12 x 8 cm and slopes up to 15 degrees, so a second floor is at most 0.96 m up. */
export const FLOOR_LIMITS = { heightMin: 0.2, heightMax: 0.96, defaultHeight: 0.6 } as const;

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
  /** true/false when the sentence says there is (or is not) a second floor, null when it does not say. */
  second_floor: boolean | null;
  floor_height_m: number | null;
  link: "stairs" | "ramp" | null;
  note: string | null;
};

export type SpecResult = { spec: RoomSpec; changes: string[] };

const emptyCounts = (): Counts => ({ table: 0, chair: 0, sofa: 0, shelf: 0, plant: 0, box: 0 });

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Clamp every number to what the room builder supports, and say what was changed. */
export function cleanRoomSpec(raw: {
  a?: unknown;
  b?: unknown;
  counts?: Partial<Record<FurnitureKind, unknown>>;
  people?: unknown;
  second_floor?: unknown;
  floor_height_m?: unknown;
  link?: unknown;
  note?: unknown;
}): SpecResult {
  const L = ROOM_LIMITS;
  const changes: string[] = [];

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
  const size_a_m = side(raw.a, L.defaultA, "Room side 1");
  const size_b_m = side(raw.b, L.defaultB, "Room side 2");

  const counts = emptyCounts();
  for (const k of FURNITURE) {
    const n = num(raw.counts?.[k]);
    if (n === null || n <= 0) continue;
    const c = Math.min(L.perKind, Math.round(n));
    if (c !== Math.round(n)) changes.push(`${Math.round(n)} ${k}s is more than ${L.perKind}: using ${c}`);
    counts[k] = c;
  }
  let total = FURNITURE.reduce((s, k) => s + counts[k], 0);
  if (total > L.furnitureTotal) {
    // Remove from the kinds with the most pieces first, so the mix stays roughly the same.
    while (total > L.furnitureTotal) {
      const biggest = FURNITURE.reduce((a, k) => (counts[k] > counts[a] ? k : a), FURNITURE[0]);
      counts[biggest]--;
      total--;
    }
    changes.push(`More than ${L.furnitureTotal} pieces of furniture: reduced to ${L.furnitureTotal}`);
  }

  let people = 0;
  const p = num(raw.people);
  if (p !== null && p > 0) {
    people = Math.min(L.people, Math.round(p));
    if (people !== Math.round(p)) changes.push(`${Math.round(p)} people is more than ${L.people}: using ${people}`);
  }

  // A second floor is on when the sentence says so, or gives a height or a way up.
  let floor: FloorSpec | null = null;
  const link = raw.link === "stairs" || raw.link === "ramp" ? raw.link : null;
  const h = num(raw.floor_height_m);
  if (raw.second_floor === true || (raw.second_floor !== false && (link !== null || (h !== null && h > 0)))) {
    let height: number = FLOOR_LIMITS.defaultHeight;
    if (h === null || h <= 0) changes.push(`Second floor height not given: using ${height} m`);
    else {
      height = Math.min(FLOOR_LIMITS.heightMax, Math.max(FLOOR_LIMITS.heightMin, Math.round(h * 100) / 100));
      if (height !== Math.round(h * 100) / 100) changes.push(`Second floor ${h} m up is outside ${FLOOR_LIMITS.heightMin} to ${FLOOR_LIMITS.heightMax} m (what the robot was trained to climb): using ${height} m`);
    }
    if (link === null) changes.push("No stairs or ramp given: using stairs");
    floor = { height_m: height, link: link ?? "stairs" };
  }

  const note = typeof raw.note === "string" ? raw.note.replace(/[\u0000-\u001f<>]/g, " ").slice(0, 120) : "";
  return { spec: { size_a_m, size_b_m, counts, people, floor, note }, changes };
}

/** The Worker's answer -> a spec. Same clamping as the rule-based reader. */
export function specFromAnswer(answer: Partial<RoomAnswer> | null | undefined): SpecResult {
  const a = answer ?? {};
  return cleanRoomSpec({
    a: a.room_width_m,
    b: a.room_depth_m,
    counts: { table: a.table, chair: a.chair, sofa: a.sofa, shelf: a.shelf, plant: a.plant, box: a.box },
    people: a.people,
    second_floor: a.second_floor,
    floor_height_m: a.floor_height_m,
    link: a.link,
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

/** Read the sentence with plain rules. Used when the Worker is unreachable or gives nothing usable. */
export function parseRoomSentence(text: string): SpecResult {
  const t =
    " " +
    text
      .toLowerCase()
      .replace(/[\u00d7]/g, "x")
      .replace(/\s+/g, " ")
      .replace(/\ba (few|couple|pair)\b(?: of)?/g, "$1") + // "a few chairs" is "few chairs", not "a chair"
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
      a = Math.round(Math.sqrt((s * 3) / 4) * 10) / 10; // assume a 3:4 room
      b = Math.round(Math.sqrt((s * 4) / 3) * 10) / 10;
      changes.push(`Read ${s} square metres as a 3:4 room, ${a} by ${b} m`);
    }
  }

  // --- counts: "2 tables", "five wooden chairs", "a sofa", "no people"
  const found: Partial<Record<FurnitureKind | "people", number>> = {};
  for (const [kind, nouns] of Object.entries(NOUNS) as [FurnitureKind | "people", string][]) {
    const none = new RegExp(`\\b(?:no|zero|without)\\s+(?:[a-z-]+\\s+){0,1}?(?:${nouns})\\b`);
    if (none.test(t)) {
      found[kind] = 0;
      continue;
    }
    const re = new RegExp(`\\b(\\d+|${Object.keys(NUMBER_WORDS).join("|")})\\s+(?:of\\s+)?(?:[a-z-]+\\s+){0,2}?(?:${nouns})\\b`, "g");
    let total = 0;
    let hit = false;
    for (const m of t.matchAll(re)) {
      const word = m[1];
      const n = /^\d+$/.test(word) ? Number(word) : NUMBER_WORDS[word];
      if (VAGUE.has(word)) changes.push(`Read "${word}" as ${n} ${kind === "people" ? "people" : kind + "s"}`);
      total += n;
      hit = true;
    }
    if (hit) found[kind] = total;
  }

  // --- a second floor: "a second floor 0.6 m up reached by stairs", "with a mezzanine and a ramp"
  const hasFloor = /\b(?:second|2nd|upper|top|upstairs)[- ](?:floor|level|storey|story)\b|\bmezzanine\b|\b(?:two|2)[- ](?:floors?|storey|story|levels?)\b|\bupstairs\b|\bloft\b/.test(t);
  const noFloor = /\b(?:no|without)\s+(?:a\s+)?(?:second|2nd|upper)\s+floor\b/.test(t);
  let floorHeight: number | null = null;
  const up = t.match(/(\d+(?:\.\d+)?)\s*(m|meters?|metres?|cm|centimet(?:er|re)s?)\s*(?:up|high|above|tall|higher)\b/) ?? t.match(/(?:raised|elevated)\s+(?:by\s+)?(\d+(?:\.\d+)?)\s*(m|meters?|metres?|cm|centimet(?:er|re)s?)\b/);
  if (up && hasFloor) floorHeight = /^c/.test(up[2]) ? Number(up[1]) / 100 : Number(up[1]);
  const implied = /\b(?:ramp|stairs?|staircase)\b/.test(t); // a staircase or ramp means there is something to climb to
  const wayUp = t.match(/\b(ramp|slope|incline|inclined|stairs?|staircase|steps)\b/);
  const link = wayUp ? (/^(ramp|slope|incline|inclined)$/.test(wayUp[1]) ? "ramp" : "stairs") : null;

  const { spec, changes: clamped } = cleanRoomSpec({
    a,
    b,
    counts: found,
    people: found.people,
    second_floor: noFloor ? false : hasFloor || implied ? true : null,
    floor_height_m: floorHeight,
    link: hasFloor || implied ? link : null,
    note: "",
  });
  const all = [...changes, ...clamped];
  const anything = FURNITURE.some((k) => spec.counts[k] > 0) || spec.people > 0 || spec.floor !== null;
  if (!anything) all.push("I could not find any furniture or people in that sentence, so the room is empty.");
  return { spec, changes: all };
}

export const plural = (k: FurnitureKind) => (k === "shelf" ? "shelves" : k === "box" ? "boxes" : k + "s");

export function describeSpec(s: RoomSpec): string {
  const parts = FURNITURE.filter((k) => s.counts[k] > 0).map((k) => `${s.counts[k]} ${s.counts[k] > 1 ? plural(k) : k}`);
  if (s.people > 0) parts.push(`${s.people} ${s.people > 1 ? "people" : "person"}`);
  const long = Math.max(s.size_a_m, s.size_b_m);
  const short = Math.min(s.size_a_m, s.size_b_m);
  if (s.floor) parts.unshift(`a second floor ${s.floor.height_m} m up (${s.floor.link})`);
  return `${short} by ${long} m room` + (parts.length ? " with " + parts.join(", ") : ", empty");
}
