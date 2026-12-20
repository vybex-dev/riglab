# Walkthrough: from a crash report to a policy that may ship

This takes a crash file from the [first walkthrough](/walkthrough-course) through practice-set building, training and the release gate. Steps 1 to 3 run on a laptop with no GPU. Step 4 is the real training run and needs a GPU (a free Kaggle session works).

## 1. Set up

```bash
uv sync --locked
uv run python tests/course_parity.py      # Python builds the same ground as the browser
uv run python tests/course_schema.py      # your courses match the shared schema
```

## 2. Build a practice set

Export your crashes from the Crash log (**Export**), then:

```bash
uv run python tests/build_practice_set.py path/to/riglab_crashes.json
```

It writes `training/practice_set.json` and prints how many crashes fell into each triage kind, which cases it skipped and why. Crashes with a course become short snippets (at most about 5.4 m, so they fit the 8 m training tile) around the failing piece, with four small variations each. Crashes without a course follow the older path unchanged. A `stretch` crash is only included if you add `--include-stretch`, and `beyond_robot` never is.

With fewer than 5 crashes the script warns that the practice ranges are narrow guesses.

## 3. Check the training mix

```bash
uv run python training/check_practice.py training/practice_set.json   # shares must sum to 1.0
uv run python training/check_task.py
```

## 4. Train

On your GPU machine or Kaggle, as in [Training and releasing](/training):

```bash
RIGLAB_PRACTICE=training/practice_set.json uv run train Riglab-Velocity-Rough \
  --env.scene.num-envs 2048 --agent.logger tensorboard
```

## 5. Score and apply the release gate

Score the new policy on the frozen sets and on your saved failed courses:

```bash
uv run python tests/score_policy.py <model.onnx|checkpoint.pt>
uv run python tests/score_terrain.py <model.onnx|checkpoint.pt>
uv run python tests/score_courses.py <model.onnx|checkpoint.pt> path/to/riglab_crashes.json
```

The new policy ships only if it clears every minimum in the [release gate](/training#release-gate) and passes more of the saved failed courses than v1 does. Whatever the result, add a row to the [failure ledger](/failure-ledger) if it did not ship. The steps for adding a policy that passes, including its version number, are in [Releasing](/release).
