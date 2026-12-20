# Failure ledger

Everything that was tried and did not ship, and every gap we know about, with the numbers. The [results](/results) page says what works; this page says what does not. Both use the same fixed 500-case test sets and seed (`12345`), so the rows are directly comparable.

## Rejected experiments

A run goes in this table when it was trained, scored on the frozen sets and **not released**. The reference row is the shipped policy.

| Experiment | Date | Mountain | Rate | Outcome |
|---|---|---:|---:|---|
| `riglab_rough_8250` (v1, reference) | n/a | 399 / 500 | 79.8 % | shipped, passes the gate |
| `rough9` | not recorded | 385 / 500 | 77.0 % | rejected, 5 cases under the gate |

The gate needs at least 78.0 % on the mountain, which is 390 of 500.

**`rough9`.** This run continued the PPO training, resumed from `model_8250`, to try to lift the mountain score. It went the other way: its best checkpoint (385 / 500) passed 14 fewer mountain cases than v1 (385 against 399, 2.8 points lower) and fell below the gate's mountain minimum, so it was never exported to `policies/` or added to `policies.json`. The walk, slope and stairs scores for this run were not recorded. The standing note from the training log is: *do not retrain the mountain without a new idea.* More iterations of the same recipe are not that.

## Known omissions and open gaps

These are not experiments. They are things the project does not do, or does only partly, that someone using or citing the numbers should know.

| Gap | Effect on results | Measured | Status |
|---|---|---|---|
| Arms carry weight but do not collide with anything, and there is no self-collision | Arm contact with the ground, the terrain or the robot's own body is not simulated | no | open |
| Mountain pass rate is about four in five, not nine in ten | 101 of 500 mountain cases end in a fall or a timeout | yes, 399 / 500 (79.8 %) | open; `rough9` tried to move it |
| Nothing has run on hardware | Every result describes a simulated robot on simulated ground | n/a | open |

The Sim-to-Real section of the Simulator, `npm run test:sim2real` and the `Riglab-Velocity-Rough-Sim2Real` task test the policy without oracle velocity or behind-torso raycasts. That is still a simulation of the real world, not the real world.

The full list of limits, including the Room safety simplifications and the AI estimates, is on [Known limitations](/limitations).

## What is missing from this ledger

Honesty runs both ways, so here is what the record does not hold:

- **Dates.** The training log does not date the `rough9` run. The only dated record is [`VERSIONS.md`](https://github.com/vybex-dev/riglab/blob/main/VERSIONS.md), last updated 2026-12-04. New entries must carry a date.
- **Other scores for `rough9`.** Only the mountain result is on file.
- **Why the arms do not collide.** The repository records that they do not, not the reason or the cost of changing it.
- **Earlier checkpoints.** `riglab_rough_500`, `riglab_walk_2500` and the rough 5, 6 and 7 checkpoints are kept in `policies/` for comparison. They were superseded, not rejected after a gate failure, and no scores for them are recorded here.

## Add an entry

When a run fails the [release gate](/training#release-gate), or you find a gap, add a row in the same pull request that records it in `VERSIONS.md`:

1. Score it on the frozen sets with `uv run python tests/reproduce_results.py <policy.onnx> --n 500`.
2. Use the same columns as the table above: what changed, the date (`YYYY-MM-DD`), passed out of 500, the rate, how it did against the gate, and the outcome.
3. Give the reason it was rejected in one paragraph. A miss with no explanation is not much use to the next person.
4. Never edit `tests/fixed_tests.json` or `tests/terrain_tests.json` to make a row look better.
