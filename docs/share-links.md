# Share links

Every challenge and every custom course can be turned into a link. Open the link and the Simulator builds the same ground and loads the same policy. Nothing is stored on a server: the whole scenario is inside the URL.

## Where to get a link

| Where | What it copies |
|---|---|
| Simulator, **Copy link** (next to **Run policy**) | The challenge or the custom course on screen, plus the selected policy. |
| Simulator, **Share link** (in the Share section) | The same link. |
| Simulator, address bar | Always holds the same link, so you can also copy it from the browser, bookmark it, or reload the page and get the same scene back. |
| Simulator, crash log, **Copy link to this fall** | The ground (or course) and policy of the selected fall. |
| Compare, **Share link** | The challenge and **both** selected policies. An uploaded model stays on your device, so it is left out. |

## What is in a link

| Parameter | Meaning |
|---|---|
| `c` | A challenge: the [challenge format](/challenge-format) JSON, URL-safe base64. |
| `u=1` | "Push past training" was on, so the wider limits apply. |
| `course` | A custom course ([Custom courses](/custom-courses)) instead of a challenge. If both are present, the course wins. |
| `p` | Policy id for the Simulator, for example `rough-8250`. The ids are the ones in `policies/policies.json`. |
| `pa`, `pb` | Policy ids for Compare robots A and B. |

An example, which opens six stairs going up:

```
https://vybex-dev.github.io/riglab/challenge.html?c=eyJncm91bmQiOiJzdGFpcnMi...&p=rough-8250
```

Links made before `course` and `p` existed (`?c=...&u=1`) still open exactly as before.

## What is not in a link

A link rebuilds the scene, not the run. These are not included, so two people who open the same link can see different falls:

- shoves and speed changes made during a run (the crash log's **Re-run** replays them; a link does not)
- the Sim-to-Real settings: body mass, motor strength, sensor preset and delay, turn rate
- your own uploaded `.onnx` model

## Safety

A link is untrusted input. Whatever it carries goes through the same checks as a pasted JSON file: `cleanChallenge` or `cleanCourse` clamp every number, drop unknown fields and report each change on screen. A damaged link is ignored and the page opens on flat ground. If the link asks for a policy this app does not have, the default policy is used and the page says so.

Browsers and chat apps start cutting very long URLs. The largest possible course link is about 1.7 kB, well inside that, and the app warns above 8,000 characters.

## For developers

The encoding lives in `web/src/shareLink.ts`, which has no DOM imports so Node can test it:

```bash
cd web
npm run test:share
```
