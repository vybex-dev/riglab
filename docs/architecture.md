# Architecture

```
riglab/
├── body/               Robot body: measurements → generated MuJoCo XML, policy_spec.json, plots, viewers
├── src/riglab/         mjlab package: robot config, tasks, terrains, custom-course world, ground-scan grid, practice sets
├── training/           Task and practice-set checks, and the practice set used to focus training
├── tests/              Fixed test sets, scorers, ONNX export, reference checks, course parity / gap / limit tests
├── policies/           Exported ONNX policies and policies.json (the version list)
├── crashes/            Exported crash logs from the browser (git-ignored)
├── web/                Vite + TypeScript site: MuJoCo WASM, ONNX Runtime Web, three.js
│   ├── *.html          One page per tool: index (landing), challenge (Simulator), compare, agent, plus small check pages
│   ├── src/            challenge, terrain, policy runner, fall detector, crash log, AI client,
│   │                   course* (builder, ground, world, report, triage, regression),
│   │                   room* (spec, layout, people, pilot, world, sim, batch, monitor, view, app),
│   │                   compare* and agent* (plan, run, report), cloudTrain / cloudModel, landingStage
│   └── tools/          Headless Node checks (room_check, room_batch, onnx_parity, policy_sim_check, sim2real_check, share_check)
├── worker/             Cloudflare Worker that relays requests to Gemini (challenge route and /room)
├── worker-train/       Cloudflare Worker that starts a Kaggle training run from the Auto agent / Simulator page
├── docs/               This documentation site (VitePress), published at /docs/ next to the app
├── .github/workflows/  ci.yml (typecheck, build, tests) and pages.yml (publishes the site once CI passes)
└── VERSIONS.md         Pinned versions, training recipe, known issues
```

## Tech stack

| Layer | Tools |
|---|---|
| Physics | MuJoCo 3.11.0 (Python and WebAssembly), MuJoCo Warp for GPU training |
| Training | mjlab 1.6.1, rsl-rl (PPO), PyTorch |
| Inference | ONNX Runtime Web 1.31.1 |
| Rendering | three.js |
| Web | Vite, TypeScript |
| AI relay | Cloudflare Workers, Google Gemini |
| Hosting | GitHub Pages via GitHub Actions |
