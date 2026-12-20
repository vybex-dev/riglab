# Contributing

Issues and pull requests are welcome. The short version also lives in [`CONTRIBUTING.md`](https://github.com/vybex-dev/riglab/blob/main/CONTRIBUTING.md), which GitHub shows when you open an issue or pull request. See the [Code of Conduct](https://github.com/vybex-dev/riglab/blob/main/CODE_OF_CONDUCT.md) and the [security policy](https://github.com/vybex-dev/riglab/blob/main/SECURITY.md). For anything larger than a small fix, please open an issue first so we can agree on the approach. When changing the robot body, edit `body/generate_body.py` and regenerate, never `body/riglab.xml` by hand, and keep the frozen test files untouched.

## Run the checks

Pull requests run the same checks you can run locally. They must pass before the site is published.

```bash
# Web: typecheck, build, and the Node behaviour tests
cd web
npm ci
npm run typecheck
npm run lint        # oxlint; any warning fails
npm run test:unit   # vitest: share links, screen-reader text, shortcut legend, axe on the shell
npm run build
npm run test:onnx && npm run test:sim && npm run test:sim2real && npm run test:course && npm run test:share
node tools/room_check.mjs --nav 2

# Python: course parity and gaps, contract tests, ONNX smoke test
uv sync --locked
uv run python tests/course_parity.py
uv run python tests/course_gaps.py
uv run python tests/course_schema.py
uv run python -m unittest discover -s tests -p "test_*.py" -v
```

## Work on these docs

The docs are plain Markdown in `docs/`, built with [VitePress](https://vitepress.dev/). A dead link fails the build.

```bash
cd docs
npm ci
npm run dev       # http://localhost:5173
npm run build     # checks every link
```

## Your first change

Four guided walkthroughs: [add a course piece](/walkthrough-course-piece), [add a terrain type](/walkthrough-terrain-type), [build a course and read its crash report](/walkthrough-course), and [go from a crash report to a policy that may ship](/walkthrough-train).

## Licence

Copyright 2026 Harsh. Licensed under the [Apache License, Version 2.0](https://github.com/vybex-dev/riglab/blob/main/LICENSE). See [`NOTICE`](https://github.com/vybex-dev/riglab/blob/main/NOTICE) for attribution and third-party material.

## Acknowledgements

- [MuJoCo](https://github.com/google-deepmind/mujoco) and [MuJoCo Warp](https://github.com/google-deepmind/mujoco_warp) for the physics.
- [mjlab](https://github.com/mujocolab/mjlab) for the training framework and the Unitree G1 task this one builds on.
- [RobotExpressive](https://threejs.org/examples/#webgl_animation_skinning_morph) by Tomás Laulhé (modified by Don McCurdy), the visual model the body was measured from.
- [three.js](https://threejs.org/) and [ONNX Runtime Web](https://onnxruntime.ai/) for rendering and in-browser inference.
