// Room safety: sentence -> RoomSpec. Try the Worker (Gemini) first; if that fails or returns
// an older schema without 3rd-floor / per-floor / width / route fields, enrich with the built-in
// rule-based parser in roomSpec.ts so every feature works in the browser right away.
import { AI_URL } from "./askAi.ts";
import { forgetRelayToken, relayHeaders } from "./relayToken.ts";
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
  "floor2_width_m",
  "floor3_width_m",
  "link",
  "route",
];

/** Ask the Worker. Throws an Error with a readable message on any problem. */
async function askWorker(text: string): Promise<Partial<RoomAnswer>> {
  let res: Response;
  try {
    res = await fetch(AI_URL.replace(/\/+$/, "") + "/room", {
      method: "POST",
      headers: { "content-type": "application/json", ...(await relayHeaders(AI_URL)) },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("could not reach the AI service");
  }
  if (res.status === 401) {
    forgetRelayToken();
    throw new Error("the AI service needs a fresh check, try again");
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
  const local = parseRoomSentence(t);
  let why = "";
  try {
    const ans = await askWorker(t);
    const workerSupportsMulti = "third_floor" in ans || "people_floor1" in ans || "route" in ans;
    if (!workerSupportsMulti) {
      // Remote Worker is still on the older 2-floor schema: merge local multi-floor, per-floor, width & route fields!
      const h2Given = !local.changes.some((c) => c.startsWith("Second floor height not given"));
      const h3Given = !local.changes.some((c) => c.startsWith("Third floor height not given"));
      const merged: Partial<RoomAnswer> = {
        ...ans,
        third_floor: local.spec.floors.length >= 2 ? true : false,
        second_floor: ans.second_floor ?? local.spec.floors.length >= 1,
        floor2_height_m: ans.floor_height_m ?? (h2Given ? local.spec.floors[0]?.height_m ?? null : null),
        floor3_height_m: h3Given ? local.spec.floors[1]?.height_m ?? null : null,
        floor2_width_m: local.spec.floors[0]?.width_m ?? null,
        floor3_width_m: local.spec.floors[1]?.width_m ?? null,
        people_floor1: local.spec.peopleByFloor[0],
        people_floor2: local.spec.peopleByFloor[1],
        people_floor3: local.spec.peopleByFloor[2],
        route: local.spec.route,
      };
      const { spec, changes } = specFromAnswer(merged);
      if (local.spec.countsByFloor) spec.countsByFloor = local.spec.countsByFloor;
      for (let i = 0; i < spec.floors.length; i++) {
        if (local.spec.floors[i]?.length_m) spec.floors[i].length_m = local.spec.floors[i].length_m;
      }
      return { spec, changes, source: "ai", why };
    }
    const { spec, changes } = specFromAnswer(ans);
    if (local.spec.countsByFloor && !spec.countsByFloor) spec.countsByFloor = local.spec.countsByFloor;
    for (let i = 0; i < spec.floors.length; i++) {
      if (!spec.floors[i].width_m && local.spec.floors[i]?.width_m) spec.floors[i].width_m = local.spec.floors[i].width_m;
      if (!spec.floors[i].length_m && local.spec.floors[i]?.length_m) spec.floors[i].length_m = local.spec.floors[i].length_m;
    }
    return { spec, changes, source: "ai", why };
  } catch (e) {
    why = e instanceof Error ? e.message : "the AI service failed";
  }
  return { spec: local.spec, changes: local.changes, source: "rules", why };
}
