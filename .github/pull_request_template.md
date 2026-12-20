## What this changes

<!-- One or two sentences. Link the issue if there is one. -->

## How I checked it

<!-- Commands you ran and what they printed, or what you tried in the browser. -->

## Checklist

- [ ] I did not edit a frozen file (`tests/fixed_tests.json`, `tests/terrain_tests.json`, `tests/score_*.py`, `body/policy_spec.json`, `body/riglab.xml`, `policies/`).
- [ ] `cd web && npm run typecheck && npm run lint && npm run test:unit && npm run build` pass.
- [ ] The Node and Python tests I touched pass (`npm run test:course`, `uv run python tests/course_parity.py`, `uv run python tests/course_schema.py`).
- [ ] I changed the Course format? Then I regenerated `schema/course.schema.json` and `tests/course_fixtures.json`.
- [ ] I added a line to `CHANGELOG.md` for anything a user would notice.
- [ ] This does not add a dependency (or I explained why in the description).
