# Room safety

The **Room safety** tab asks a different question: *can the robot cross a furnished room with people walking in it without touching anyone?* The tab is loaded only when you open it and removes itself completely when you leave.

1. **Sentence to room spec.** A sentence becomes a `RoomSpec`: the room size, how many tables, chairs, sofas, shelves, plants and boxes, and how many people. The AI (route `POST /room` on the relay Worker) never chooses positions. If the Worker is unreachable or not yet updated, plain built-in rules read the sentence instead, and the page says which reader was used.
2. **Layout by code.** `roomLayout.ts` places everything. Pieces never overlap (3 cm gap) or leave the walls, nothing stands on the start or goal (0.9 m free around each), and a free path of at least 0.55 m clearance always exists from start to goal. A piece that cannot be placed is left out and the notes say so. The same spec and seed always give the same room.
3. **People.** Each person is a 22 cm radius, 1.64 m tall capsule walking between random points with a simple social-force model. People never react to the robot. That is on purpose: it is what the robot is tested against.
4. **Two pilots.** The v1 policy only takes a forward speed (0–1.0 m/s) and a turn rate (±0.5 rad/s), so that is all a pilot may control. **NAIVE** follows the free path and ignores people. **CAREFUL** is the same follower plus a speed limit for people in front of it. The CAREFUL numbers were fixed before any batch was run and are not tuned to make it win.
5. **Collision monitor.** Any contact between the robot and a wall, a piece of furniture or a person is counted once per encounter, with the robot's speed at that moment, so a robot that stood still while someone walked into it can be told apart from one that drove into them.
6. **Batch.** Run 20 seeded variations. Seed *n* gives the same furniture, start, goal and walking people for both pilots, so only the pilot differs. Read the report and replay the worst run.

Falls and collisions in a room are shown only there. They are never written to the crash log.

The room code is plain TypeScript with no DOM, so it can be checked from the terminal (Node 22.18+; on 22.6–22.17 add `--experimental-strip-types`):

```bash
cd web
node tools/room_check.mjs              # sentence reader, layout rules, people rules, height scan sees only the floor, robot can cross a room (about a minute)
node tools/room_check.mjs --nav 60     # more navigation runs
node tools/room_batch.mjs "a 6 by 8 m room with 2 tables, 5 chairs and 4 people"   # the same 20-variation batch, printed as text
```
