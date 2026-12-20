# Getting started

## Use the web app

Open the **[live demo](https://vybex-dev.github.io/riglab/challenge.html)**, pick a preset or describe some terrain, and press run.

To go further, open **[Compare](https://vybex-dev.github.io/riglab/compare.html)** to race two policies on the same ground, or **[Auto agent](https://vybex-dev.github.io/riglab/agent.html)** to test your own `.onnx` model on every ground.

## Run the web app locally

Requires Node.js 22+.

```bash
cd web
npm ci
npm run dev        # http://localhost:5173
```

`npm run dev` and `npm run build` first sync the body, the policies and the ONNX Runtime WASM files into `public/` (`public/models/riglab.xml`, `public/models/policies/`, `public/models/policies.json` and `public/ort/` are generated copies and are git-ignored). The AI relay and training Worker addresses default to the project's own Workers; override them with `VITE_AI_URL` and `VITE_TRAIN_URL`.

```bash
# production build for GitHub Pages (served from /<repo name>/)
VITE_BASE=/riglab/ npm run build
```

## Set up the Python side (body, training, scoring)

Requires Python 3.12 and [uv](https://docs.astral.sh/uv/).

```bash
git clone https://github.com/vybex-dev/riglab.git
cd riglab
uv sync

# regenerate the physics body from measurements
uv run python body/measure_model.py     # only if the visual model changed
uv run python body/generate_body.py     # writes body/riglab.xml

# check that mjlab builds the task with 153 inputs and 12 outputs
uv run python training/check_task.py
```

> **Pin matters.** `uv add mujoco` on its own installs MuJoCo 4.x and breaks mjlab. Use `uv add "mjlab==1.6.1" "mujoco==3.11.0"`.
