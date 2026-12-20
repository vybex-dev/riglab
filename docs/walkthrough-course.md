# Walkthrough: build a course and read its crash report

About ten minutes, no install. You will build a course, watch the robot fail on it, and read what the crash report says about why.

## 1. Open the builder

Open the [Simulator](https://vybex-dev.github.io/riglab/#/challenge) and choose the **Custom course** tab. Pick the preset **Slope then wet floor** from the list and load it. The page switches to course mode, and the side-view preview shows a slope up, a flat stretch, and a blue wet patch.

## 2. Make it harder than the robot can handle

Pieces whose label turns amber are outside what the policy practised. Try this:

1. In the piece list, set the slope to **20 degrees** (the trained range stops at 15).
2. Drag the wet patch's grip down to **0.1** (ice).

The badge changes to **Outside trained range** and lists both values. Nothing is silently changed: values past a physical limit are clamped and listed under the badge, and values that are merely unusual are kept and badged.

## 3. Run it and let it fall

Press run. The robot walks toward +x. If it reaches 1 m past the last piece it passes. If it falls, the run stops at the first of the four fall reasons. If it is still up when the time limit runs out, the readout says **Timed out** and no crash is written (it did not fall).

A fall is saved in the **Crash log**. Buttons on each entry:

- **Re-run** plays the same course with the same shoves and speed changes and tells you whether it reproduced.
- **Watch** shows the last two seconds in slow motion.

## 4. Read the crash report

A course crash is the ordinary crash record plus two extra fields, `course` and `course_report`. The cause line is built from fixed rules, so the same fall always reads the same way, for example:

> Head or torso hit 8.2 m into the course, 1.2 m into flat ground, 0.7 m into a wet patch (grip 0.5), right after slope up 8 deg.

The **triage** label tells you what to do with it:

| Label | What it means | What training does |
|---|---|---|
| `needs_practice` | Known pieces, inside the trained range, in a new combination | Included |
| `cant_see` | The robot was on or just left a wet patch. Its height scan cannot see grip. | Included; the gait can become more careful but cannot learn to avoid the patch |
| `stretch` | A piece is outside the trained range but not absurd | Left out unless you pass `--include-stretch` |
| `beyond_robot` | A piece is past what the body can do (for example a stair rise above 12 cm) | Never included |

Your 20 degree slope should come out `stretch`. Try a 14 cm stair rise to see `beyond_robot`.

## 5. Keep your work

Use **Save course** to keep the course in this browser, or **Export JSON** to download `riglab_course.json`. In the Crash log, **Export** downloads every crash as one file. Browsers can lose storage, so export now and then.

Next: [from a crash report to a policy that may ship](/walkthrough-train).
