# Contributing to riglab

Thanks for helping. Issues and pull requests are welcome. For anything bigger than a small fix, please open an issue first so we can agree on the approach.

The full guide, with the reasons behind each rule, is in the docs: <https://vybex-dev.github.io/riglab/docs/contributing>. This page is the short version GitHub shows you when you open an issue or pull request.

## Ground rules

- **Never edit the frozen files.** `tests/fixed_tests.json` and `tests/terrain_tests.json` stay as they are so scores remain comparable. The same goes for `tests/score_policy.py`, `tests/score_terrain.py`, `tests/export_onnx.py`, `body/policy_spec.json` and everything in `policies/`.
- **The robot body is generated.** Change `body/generate_body.py` and regenerate. Never edit `body/riglab.xml` by hand.
- **Files in `web/public/models/` are copies.** Edit the source they are copied from.
- **The policy contract is frozen** at 153 inputs. A change to it needs a new policy trained from scratch.
- **No new dependencies** without agreeing it in an issue first.

## Run the checks

Pull requests run these. They must pass before the site is published.

```bash
cd web
npm ci
npm run typecheck
npm run lint
npm run test:unit
npm run build
npm run test:onnx && npm run test:sim && npm run test:sim2real && npm run test:course && npm run test:share && npm run test:shell && npm run test:worker
node tools/room_check.mjs --nav 2

cd ..
uv sync --locked
uv run python tests/course_parity.py
uv run python tests/course_gaps.py
uv run python tests/course_schema.py
uv run python -m unittest discover -s tests -p "test_*.py" -v
```

If you change the Course format (`web/src/course.ts`), regenerate the shared schema and the fixtures, then commit both:

```bash
cd web && node tools/course_schema.mjs
cd .. && node tests/make_course_fixtures.mjs
```

## Your first change

Guided walkthroughs with real commands:

- [Add a course piece](https://vybex-dev.github.io/riglab/docs/walkthrough-course-piece)
- [Add a terrain type](https://vybex-dev.github.io/riglab/docs/walkthrough-terrain-type)
- [Walkthrough: build a course and read its crash report](https://vybex-dev.github.io/riglab/docs/walkthrough-course)
- [Walkthrough: from a crash report to a policy that may ship](https://vybex-dev.github.io/riglab/docs/walkthrough-train)

## Pull requests

Keep each pull request to one change, say what you checked, and tick the boxes in the template. If a change affects a score, a policy or a limit, say so in the description and add a line to `CHANGELOG.md`.

By contributing you agree your work is released under the [Apache License 2.0](LICENSE). Please follow the [Code of Conduct](CODE_OF_CONDUCT.md). To report a security problem, see [SECURITY.md](SECURITY.md) and do not open a public issue.
