# Custom courses

The **Custom course** tab on the Simulator page chains pieces (`flat`, `stairs`, `slope`, `mountain`, `rough`) end to end from x = 1.0 m, with optional full-width **wet-floor patches** (lower friction).

- **Builder.** Saved courses and presets, piece and patch editing, a live height-profile preview, and JSON import / export. Courses are stored in the browser (`localStorage`).
- **Honest limits.** Values are clamped to sane physical limits, but may go past what the policy was trained on. Those pieces get a *trained-range* badge instead of being silently changed.
- **Crash report (v2).** A fall on a course records the ground hash, trained-range status, progress, the failing piece, the wet-patch state, peak foot slip in the last 2 s, the 105 height-scan distances and a one-line cause.
- **Triage.** Every course crash is labelled `needs_practice`, `cant_see`, `stretch` or `beyond_robot`, by looking only at the failing piece and the one before it.
- **Regression.** **Re-run all course crashes** replays every saved course crash against the selected policy at up to 8× speed and shows a results table you can copy or download.

Checks and tools:

```bash
uv run python tests/course_parity.py                       # Python course_world.py matches web/src/courseGround.ts
uv run python tests/course_gaps.py                         # no gap, pit or ramp next to a staircase
node tests/course_limits.mjs                               # course length limits
node tests/make_course_fixtures.mjs                        # regenerate tests/course_fixtures.json from the TypeScript builder
uv run python tests/build_practice_set.py <export.json>    # <= 5.4 m training snippets around needs_practice and cant_see failures
uv run python tests/build_practice_set.py <export.json> --include-stretch   # also add `stretch` (beyond_robot is never included)
uv run python training/check_practice.py training/practice_set.json         # sub-terrain shares sum to 1.0
uv run python tests/score_courses.py <model.onnx|checkpoint.pt> <export.json>  # how many saved failed courses now pass
```

## Build from a sentence

Type a route under **Describe a course**. Anything the pieces cannot express is designed from free boxes, marked as outside the training range (not yet used in Python training). The AI picks pieces (flat, stairs, slope, mountain, rough) and wet or icy patches. Values are scaled to the robot and clamped to the trained range, and anything approximated or not built is listed. This needs the relay Worker redeployed (`cd worker && npx wrangler deploy`) for its `POST /course` route.
