// Room safety: sentence -> RoomSpec. Try the Worker (Gemini) first; if that fails for any reason,
// read the sentence with the plain rules in roomSpec.ts. Either way the result goes through the same
// clamping, and the person is told which reader was used and what was changed.
import { AI_URL } from "./askAi.ts";
import { parseRoomSentence, specFromAnswer, type RoomAnswer, type RoomSpec } from "./roomSpec.ts";

export type RoomRead = {
  spec: RoomSpec;
  /** What the reader changed or assumed, one line each. */
  changes: string[];
  source: "ai" | "rules";
  /** Why the rule-based reader was used instead of the AI (empty when the AI answered). */
  why: string;
};

const FIELDS: (keyof RoomAnswer)[] = [
  "room_width_m",
  "room_depth_m",
  "table",
  "chair",
  "sofa",
  "shelf",
  "plant",
  "box",
  "people",
  "people_floor1",
  "people_floor2",
  "people_floor3",
  "second_floor",
  "third_floor",
  "floor_height_m",
  "floor2_height_m",
  "floor3_height_m",
  "link",
  "route",
];

/** Ask the Worker. Throws an Error with a readable message on any problem. */
async function askWorker(text: string): Promise<Partial<RoomAnswer>> {
  let res: Response;
  try {
    res = await fetch(AI_URL.replace(/\/+$/, "") + "/room", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("could not reach the AI service");
  }
  if (res.status === 429) throw new Error("too many requests to the AI service");
  if (res.status === 403) throw new Error("this site is not allowed to use the AI service");
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.room || typeof data.room !== "object") throw new Error(data?.error || "the AI service has not been updated with the room route yet");
  const room = data.room as Partial<RoomAnswer>;
  if (FIELDS.every((k) => room[k] === null || room[k] === undefined)) throw new Error("the AI service found nothing in that sentence");
  return room;
}

export async function readRoom(text: string): Promise<RoomRead> {
  const t = text.trim().slice(0, 500);
  let why = "";
  try {
    const { spec, changes } = specFromAnswer(await askWorker(t));
    return { spec, changes, source: "ai", why };
  } catch (e) {
    why = e instanceof Error ? e.message : "the AI service failed";
  }
  const { spec, changes } = parseRoomSentence(t);
  return { spec, changes, source: "rules", why };
}
