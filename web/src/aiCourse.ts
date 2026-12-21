// Sentence -> Course. The AI only picks pieces; scaling and limits are plain code here.
import { ROBOT_SCALE } from "./aiChallenge.ts";
import { AI_URL } from "./askAi.ts";
import { COURSE_TRAINED, cleanBlocks, cleanCourse, type Course } from "./course.ts";
import { layoutCourse } from "./courseGround.ts";
import { forgetRelayToken, relayHeaders } from "./relayToken.ts";

type AiPiece = { type: string; direction?: string } & Record<string, unknown>;
export type CourseAnswer = { pieces: AiPiece[]; speed_mps: number | null; size_basis: string; approximated: string[]; unsupported: string[]; blocks?: unknown[] };

export function courseFromAnswer(a: CourseAnswer, sentence: string) {
  const changes: string[] = [];
  const k = a.size_basis === "robot" ? 1 : ROBOT_SCALE;
  const fit = (name: string, v: unknown, range: readonly [number, number], fallback: number, scale = 1) => {
    if (typeof v !== "number") return fallback;
    const scaled = Math.round(v * scale * 10) / 10;
    const out = Math.min(range[1], Math.max(range[0], scaled));
    if (out !== v) changes.push(`${name}: ${v} \u2192 ${out} for this robot`);
    return out;
  };
  const t = COURSE_TRAINED;
  const name = sentence.length > 60 ? sentence.slice(0, 59) + "\u2026" : sentence;
  const blocks = cleanBlocks(a.blocks);
  if (blocks.length) {
    // A free design sits on flat ground that reaches just past its last block; that is the finish.
    const end = Math.max(...blocks.map((b) => b.x + b.length));
    const length_m = Math.min(15, Math.max(1, end - 0.5));
    const design = cleanCourse({ name, note: sentence.slice(0, 200), speed_mps: 0.5, pieces: [{ type: "flat", length_m }], blocks });
    return { course: design.course, changes: design.changes };
  }
  const pieces = a.pieces.map((p) => {
    const direction = p.direction === "down" ? "down" : "up";
    if (p.type === "stairs")
      return { type: "stairs", direction, rise_cm: fit("stair height (cm)", p.rise_cm, t.rise_cm, 6, k), tread_cm: fit("stair depth (cm)", p.tread_cm, t.tread_cm, 35), steps: fit("steps", p.steps, t.steps, 5) };
    if (p.type === "slope")
      return { type: "slope", direction, run_m: p.length_m ?? 3, slope_deg: fit("slope (deg)", p.slope_deg, t.slope_deg, 8) };
    if (p.type === "mountain")
      return { type: "mountain", slope_deg: fit("mountain slope (deg)", p.slope_deg, t.mountain_slope_deg, 13), rough_cm: fit("bumps (cm)", p.rough_cm, t.rough_cm, 3, k) };
    if (p.type === "rough")
      return { type: "rough", length_m: p.length_m ?? 4, rough_cm: fit("bumps (cm)", p.rough_cm, t.rough_cm, 3, k) };
    return { type: "flat", length_m: p.length_m ?? 2 };
  });
  const base = { name, note: sentence.slice(0, 200), speed_mps: fit("speed (m/s)", a.speed_mps, t.speed_mps, 0.5), pieces };
  // Wet or icy pieces become floor patches, placed where cleaning actually put each piece.
  const patches = layoutCourse(cleanCourse(base).course).spans.flatMap((s) => {
    const grip = a.pieces[s.index]?.grip;
    return typeof grip === "number" ? [{ start_m: s.x0, length_m: s.x1 - s.x0, grip: fit("grip", grip, t.grip, 1) }] : [];
  });
  const cleaned = cleanCourse({ ...base, patches });
  return { course: cleaned.course as Course, changes: [...changes, ...cleaned.changes] };
}

export async function askCourseAi(text: string): Promise<CourseAnswer> {
  const res = await fetch(AI_URL.replace(/\/+$/, "") + "/course", {
    method: "POST",
    headers: { "content-type": "application/json", ...(await relayHeaders(AI_URL)) },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 401) forgetRelayToken();
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || "The AI service could not help.");
  if (!data?.course) throw new Error("The AI relay needs to be redeployed before it can build courses.");
  return data.course as CourseAnswer;
}
