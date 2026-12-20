<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="web/public/logo-white.svg">
  <source media="(prefers-color-scheme: light)" srcset="web/public/logo.svg">
  <img src="web/public/logo.svg" alt="riglab" height="64">
</picture>

**Describe the ground. Watch a humanoid try to walk it.**

<img src="docs/demo.gif" alt="The riglab humanoid climbing six stairs, taking a shove and reaching the finish line, all running in the browser" width="720">

<sub>Recorded from the live Simulator: stairs, a shove, a finish. [Try it yourself](https://vybex-dev.github.io/riglab/challenge.html).</sub>

[![CI](https://github.com/vybex-dev/riglab/actions/workflows/ci.yml/badge.svg)](https://github.com/vybex-dev/riglab/actions/workflows/ci.yml)
[![Publish site](https://github.com/vybex-dev/riglab/actions/workflows/pages.yml/badge.svg)](https://github.com/vybex-dev/riglab/actions/workflows/pages.yml)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
![Python](https://img.shields.io/badge/python-3.12-3776AB?logo=python&logoColor=white)
![MuJoCo](https://img.shields.io/badge/MuJoCo-3.11.0-orange)
![mjlab](https://img.shields.io/badge/mjlab-1.6.1-black)

[**Live demo**](https://vybex-dev.github.io/riglab/challenge.html) · [**Docs**](https://vybex-dev.github.io/riglab/docs/) · [Results](https://vybex-dev.github.io/riglab/docs/results) · [Failure ledger](https://vybex-dev.github.io/riglab/docs/failure-ledger) · [Contributing](https://vybex-dev.github.io/riglab/docs/contributing)

</div>

---

A 1.2 m simulated humanoid, trained with reinforcement learning to walk over stairs, slopes, rough ground and a rocky mountain, running **entirely in your browser** (MuJoCo in WebAssembly, an ONNX policy, three.js). Type a sentence or upload a photo of terrain and an AI turns it into a challenge the robot has to survive. Chain pieces into your own course, drop the robot into a room full of walking people, race two policies, or let an agent stress-test your own model. Every result can be shared as a link.

Every number is reproducible: fixed test sets, a fixed seed, written pass rules. The weak spots are published too (the mountain climb passes about four times in five), along with every run that did not ship, in the [failure ledger](https://vybex-dev.github.io/riglab/docs/failure-ledger).

## Run it

```bash
cd web
npm ci
npm run dev        # http://localhost:5173
```

Needs Node.js 22+. For the Python side (body, training, scoring) you need Python 3.12 and [uv](https://docs.astral.sh/uv/); see [Getting started](https://vybex-dev.github.io/riglab/docs/getting-started).

## Where to read more

The full documentation, with search, is at **[vybex-dev.github.io/riglab/docs](https://vybex-dev.github.io/riglab/docs/)**. Its source is in [`docs/`](docs/).

| I want to... | Read |
|---|---|
| use the three tools | [Modes](https://vybex-dev.github.io/riglab/docs/modes) |
| build a course or test a room | [Custom courses](https://vybex-dev.github.io/riglab/docs/custom-courses), [Room safety](https://vybex-dev.github.io/riglab/docs/room-safety) |
| send someone an exact scenario | [Share links](https://vybex-dev.github.io/riglab/docs/share-links) |
| see the scores | [Results](https://vybex-dev.github.io/riglab/docs/results) |
| see what did not work | [Failure ledger](https://vybex-dev.github.io/riglab/docs/failure-ledger) |
| train and score a policy | [Training and releasing](https://vybex-dev.github.io/riglab/docs/training) |
| change the code | [Architecture](https://vybex-dev.github.io/riglab/docs/architecture), [Contributing](https://vybex-dev.github.io/riglab/docs/contributing) |
| find a section of the old README | [Where things moved](https://vybex-dev.github.io/riglab/docs/moved) |

Pinned versions and the training recipe are in [`VERSIONS.md`](VERSIONS.md).

## Licence

Copyright 2026 Harsh. Licensed under the [Apache License, Version 2.0](LICENSE). See [`NOTICE`](NOTICE) for attribution and third-party material.
