import { expect, test } from "vitest";
import { parseRoomLink, roomQuery } from "../src/roomShare.ts";
import { parseRoomSentence } from "../src/roomSpec.ts";

test("a room with floors and a map survives a link", () => {
  const spec = { ...parseRoomSentence("a 10 by 12 m room with 3 floors, 2 tables and 4 people").spec, walls: true };
  const wall = Uint8Array.from({ length: 73 * 73 }, (_, i) => (i % 7 ? 0 : 1));
  for (const s of [spec, { ...spec, map: { kind: "maze" as const, nx: 73, ny: 73, wall, start: 5, goal: 99, explore: true } }]) {
    const q = roomQuery({ spec: s, seed: 7, careful: true, sentence: "hi" });
    const back = parseRoomLink(q)!;
    expect(back.seed).toBe(7);
    expect(back.spec.floors).toEqual(s.floors);
    expect(back.spec.counts).toEqual(s.counts);
    expect(back.spec.map).toEqual((s as { map?: unknown }).map);
    expect(q.length).toBeLessThan(8000);
  }
  expect(parseRoomLink("?room=junk")).toBeNull();
});
