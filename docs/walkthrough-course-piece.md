# Walkthrough: add a course piece

A course piece is one segment of a [custom course](/custom-courses): `flat`, `stairs`, `slope`, `mountain` or `rough`. This walks through adding a new one. The example is a **hump** (a short raised bump with `length_m` and `height_cm`), which is on the later-ideas list.

A piece lives in two languages that must build the same ground, so it touches more than six files. The tests tell you which ones you forgot, which is why you start with the test.

## 1. Start from a failing test

Add a course that uses your piece to `tests/make_course_fixtures.mjs` (copy the shape of an existing one: a `name` and a `course` object). Do not run it yet.

Now add the piece's type to the `Piece` union in `web/src/course.ts`:

```ts
| { type: "hump"; length_m: number; height_cm: number }
```

`cd web && npm run typecheck` points at some of the places that need handling (an exhaustive `switch` fails). Others fall through to a default, so also work through the lists below and search for `"rough"` to find every place a piece type is named.

## 2. The TypeScript side

| File | What to add |
|---|---|
| `web/src/course.ts` | `defaultPiece("hump")`, its length in `pieceLength`, its limits in `COURSE_SANE` (the hard clamp) and, if the policy was trained on it, `COURSE_TRAINED`; a case in `cleanCourse` that clamps and reports values the way the other pieces do; a case in `describeCourse` and `proxyChallenge` |
| `web/src/courseGround.ts` | The ground height under the piece (height-field), or box geoms if it has vertical faces like stairs. Every ground geom keeps `contype="1" conaffinity="2"` and stays in MuJoCo group 0, because the policy's 105 height rays only hit group 0 |
| `web/src/courseBuilder.ts` | An entry in the type list, and the sliders for the piece's fields. A slider label turns amber outside the trained range |
| `web/src/courseTriage.ts` | How the piece is named in the cause line, and the "beyond the robot" threshold for its values (`BEYOND_ROBOT`) |

`courseWorld.ts` turns the geometry into MuJoCo XML and normally needs no change.

## 3. The Python side

| File | What to add |
|---|---|
| `src/riglab/course_world.py` | The same layout, height and (if any) box rules as `courseGround.ts`, drawing random numbers in the same order |
| `src/riglab/practice.py` | How a snippet around a failed hump is trimmed to fit the 8 m tile, and how its values are varied for practice |

If the piece uses random bumps, the draw order is part of the contract: change it in one language and `ground_hash` no longer matches.

## 4. Make the tests pass

```bash
cd web
node tools/course_schema.mjs        # add the piece to the schema generator first, then rewrite the schema
cd .. && node tests/make_course_fixtures.mjs    # regenerates tests/course_fixtures.json
uv run python tests/course_parity.py     # fails until course_world.py matches the browser
uv run python tests/course_schema.py     # fails until the schema knows the piece
uv run python tests/course_gaps.py       # no gap or pit next to your piece
cd web && npm run test:course && npm run build
```

`course_parity.py` prints the first node where the two languages disagree, and the 8-character `ground_hash` must match in both. Commit the regenerated `schema/course.schema.json` and `tests/course_fixtures.json` with your change, and add a line to `CHANGELOG.md`.

## Do not

Do not add a new fall reason or a new policy input. The 153-input policy is frozen, so a piece can only change what the height scan sees and the friction. Anything the robot cannot see (water, grip) is a `cant_see` case, not something training can teach it to avoid.
