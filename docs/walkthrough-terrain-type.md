# Walkthrough: add a terrain type

A terrain type here means a new `Ground` for the single-challenge mode (today: `flat`, `stairs`, `slope`, `mountain`, `rough`), and the matching training ground. It touches both the website and the training code. If you only want a new kind of segment in a custom course, use [Add a course piece](/walkthrough-course-piece) instead.

The example is **steps with a landing** (a flat stretch half way up a staircase).

## 1. Start from the type

Add the name to `Ground` and `GROUNDS` in `web/src/challenge.ts`. Then run:

```bash
cd web && npm run typecheck
```

Any record keyed by ground that does not handle it is a type error. Switches with a default will not complain, so also search for `"mountain"` to find every place a ground is named.

## 2. The website

| File | What to add |
|---|---|
| `web/src/challenge.ts` | Defaults and limits for any new field, its case in `cleanChallenge`, and a preset in `PRESETS`. Keep the existing exports and their signatures, other pages import them |
| `web/src/terrain.ts` | `buildWorld`: the MuJoCo geometry. Every ground geom has `contype="1" conaffinity="2"` and stays in group 0 (the policy's height rays only hit group 0) |
| `web/src/challengeControls.ts`, `compareControls.ts`, `routes/challengeRoute.ts`, `routes/compareRoute.ts` | The ground select and the sliders for its fields |
| `web/src/compareStage.ts`, `simWorker.ts` | Anything that switches on the ground while running |
| `web/src/announce.ts`, `crashLog.ts` | The screen-reader sentence and the one-line description used in the crash list |
| `web/src/agentPlan.ts`, `agentExecutor.ts`, `agentReport.ts` | Whether the Auto agent should test it, and how it is reported |

## 3. Training and scoring

| File | What to add |
|---|---|
| `src/riglab/terrains.py` | A sub-terrain class like `MountainTerrainCfg`, and an entry in `make_riglab_terrains_cfg` |
| `src/riglab/practice.py` | The ground's family in `family_of` and `FAMILIES`, its trained range in `LIMITS`, and its share in the mix |
| `tests/make_terrain_tests.py`, `tests/score_terrain.py` | Do **not** change these or `tests/terrain_tests.json`. They are frozen so scores stay comparable. Make a separate new test file for the new ground |

A new ground is not covered by the existing policy. Expect it to fail until a policy has been trained on it, and record that outcome in the [failure ledger](/failure-ledger) even if it does not ship.

## 4. Check it

```bash
cd web
node tools/course_schema.mjs        # rewrite schema/challenge.schema.json (add the new ground to the generator first)
npm run typecheck && npm run lint && npm run test:unit && npm run build
npm run test:course && npm run test:share
cd .. && uv run python tests/course_schema.py
uv run python -m unittest discover -s tests -p "test_*.py"
```

`course_schema.py` fails if the Python trained ranges in `practice.py` differ from `challenge.ts`, which is the usual mistake when a ground gets a new limit. Add a line to `CHANGELOG.md` before you open the pull request.
