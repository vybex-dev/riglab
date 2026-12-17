// HUD, race track, effort/slip readouts, and telemetry banner painting for the Simulator page.
import type { Challenge } from "./challenge.ts";
import { describeCourse, type Course, type Piece } from "./course.ts";
import type { CourseBuilder } from "./courseBuilder.ts";
import type { CourseWorld } from "./courseWorld.ts";
import { REASON_TEXT, describeChallenge } from "./crashLog.ts";
import type { Verdict } from "./fallDetector.ts";
import type { PhysicsBody } from "./physicsBody.ts";
import type { PolicyRunner } from "./policyRunner.ts";
import { $ } from "./challengeControls.ts";
import type { ReplayState, ScriptState } from "./challengeCrashUi.ts";

const cap1 = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const pieceShortLabel = (p: Piece) =>
  p.type === "stairs" || p.type === "slope" ? `${p.type} ${p.direction}` : p.type;

export type UiState = {
  body: PhysicsBody;
  runner: PolicyRunner;
  challenge: Challenge;
  activeCourse: Course | null;
  activeCourseWorld: CourseWorld | null;
  courseBuilder: CourseBuilder;
  running: boolean;
  stopOnFail: boolean;
  verdict: Verdict | null;
  finishedAt: number | null;
  timedOutAt: number | null;
  timeLimit: number | null;
  goalX: number | null;
  shoves: { t: number; force_n: number }[];
  lastShove: number;
  pushBannerText: string;
  pushBannerUntil: number;
  replay: ReplayState | null;
  script: ScriptState | null;
  runLabel: string;
};

export function createChallengeTelemetry() {
  const cache = new Map<string, string>();
  const put = (id: string, v: string) => {
    if (cache.get(id) !== v) {
      cache.set(id, v);
      $(id).textContent = v;
    }
  };

  const clearAnnounced = () => cache.delete("announced");

  function paintScenario(goalX: number | null) {
    $("flag").hidden = goalX === null;
    put("endLbl", goalX === null ? "Open ground" : `Finish, ${goalX.toFixed(1)} m`);
  }

  function paintUi(st: UiState) {
    const { body, runner, challenge, activeCourse, activeCourseWorld } = st;
    const s = runner.status();
    const q = body.data.qpos;
    const dist = Math.max(0, q[0]);
    const hud = $("hud");
    const why = $("why");
    const pill = $("pillState");

    let tone: "idle" | "run" | "fell" | "done" = "idle";
    let label = runner.time > 0 ? "Paused" : "Ready";
    let whyText = "";
    let head = runner.time > 0 ? "Paused" : "Ready to walk";
    let sub =
      runner.time > 0
        ? `Reached ${dist.toFixed(2)} m so far.`
        : "Pick a scenario or describe the ground, then press Run policy.";
    let headTone: "idle" | "win" | "loss" = "idle";
    let pillText = "";
    let pillTone = "";

    if (st.replay) {
      tone = "run";
      label = "Replaying fall";
      whyText = "Last 2 s";
      head = "Replaying saved crash";
      sub = st.replay.label;
      pillText = "Replay";
      pillTone = "live";
    } else if (st.script && st.script.matched !== null) {
      if (st.script.matched) {
        tone = "fell";
        label = `Reproduced at ${st.verdict!.time.toFixed(1)} s`;
        whyText = cap1(REASON_TEXT[st.verdict!.reason]);
        head = "Crash reproduced";
        headTone = "loss";
        sub = `${cap1(REASON_TEXT[st.verdict!.reason])} at ${st.verdict!.time.toFixed(1)} s (saved: ${st.script.record.time.toFixed(1)} s).`;
        pillText = "Matched";
        pillTone = "lose";
      } else if (st.verdict) {
        tone = "fell";
        label = `Fell at ${st.verdict.time.toFixed(1)} s`;
        whyText = cap1(REASON_TEXT[st.verdict.reason]);
        head = "Crashed differently";
        headTone = "loss";
        sub = `${cap1(REASON_TEXT[st.verdict.reason])} at ${st.verdict.time.toFixed(1)} s (saved: ${REASON_TEXT[st.script.record.reason]} at ${st.script.record.time.toFixed(1)} s).`;
        pillText = "Changed";
        pillTone = "live";
      } else {
        tone = "done";
        label = "Did not crash";
        head = "Re-run stayed up";
        headTone = "win";
        sub = `Did not crash (saved: ${REASON_TEXT[st.script.record.reason]} at ${st.script.record.time.toFixed(1)} s).`;
        pillText = "Stayed up";
        pillTone = "win";
      }
    } else if (st.verdict) {
      tone = "fell";
      label = `Fell at ${st.verdict.time.toFixed(1)} s`;
      whyText = cap1(REASON_TEXT[st.verdict.reason]);
      head = `Fell at ${st.verdict.time.toFixed(1)} s`;
      headTone = "loss";
      sub =
        `${cap1(REASON_TEXT[st.verdict.reason])} at x = ${st.verdict.x.toFixed(2)} m. ${st.verdict.detail}` +
        (st.running ? " Still running." : "");
      pillText = "Fell";
      pillTone = "lose";
    } else if (st.finishedAt !== null) {
      tone = "done";
      label = activeCourse ? `Passed in ${st.finishedAt.toFixed(1)} s` : `Finished in ${st.finishedAt.toFixed(1)} s`;
      head = label;
      headTone = "win";
      sub = `Reached the ${st.goalX!.toFixed(1)} m finish with ${st.shoves.length} shove(s).`;
      pillText = activeCourse ? "Passed" : "Finished";
      pillTone = "win";
    } else if (st.timedOutAt !== null) {
      tone = "fell";
      label = `Timed out at ${dist.toFixed(1)} m`;
      head = label;
      headTone = "loss";
      sub = `Reached ${dist.toFixed(1)} m before the ${st.timeLimit!.toFixed(1)} s time limit without falling.`;
      pillText = "Timed out";
      pillTone = "lose";
    } else if (st.running) {
      tone = "run";
      label = st.script ? "Re-running crash" : "Walking";
      head = st.script ? "Re-running saved crash" : "Walking";
      sub = `${dist.toFixed(2)} m covered, ${st.shoves.length} shove(s).`;
    }

    if (hud.dataset.tone !== tone) hud.dataset.tone = tone;
    put("status", label);
    why.hidden = !whyText;
    if (whyText) {
      put("why", whyText);
      why.title = st.verdict?.detail ?? "";
    }
    pill.hidden = !pillText;
    if (pillText) {
      put("pillState", pillText);
      pill.dataset.tone = pillTone;
    }
    put("t_time", runner.time.toFixed(1));
    const tLeftEl = $("t_left");
    if (st.timeLimit !== null) {
      const left = Math.max(0, st.timeLimit - runner.time);
      tLeftEl.hidden = false;
      put("t_left", ` \u00b7 ${left.toFixed(1)} s left`);
    } else {
      tLeftEl.hidden = true;
    }
    put("t_x", dist.toFixed(2));
    put("t_speed", Math.max(0, body.data.qvel[0]).toFixed(2));
    put("t_upright", s.upright.toFixed(2));
    put("t_height", Math.max(0, s.height).toFixed(2));
    const feel = runner.feel();
    $("effL").style.width = `${Math.round(feel.leftEffort * 100)}%`;
    $("effR").style.width = `${Math.round(feel.rightEffort * 100)}%`;
    $("slipL").classList.toggle("on", feel.leftSlip);
    $("slipR").classList.toggle("on", feel.rightSlip);
    $("prog").style.width = st.goalX ? `${Math.max(0, Math.min(1, dist / st.goalX)) * 100}%` : "0%";
    const pushEl = $("push");
    const showPush =
      (!st.replay && !(st.verdict && st.stopOnFail) && st.finishedAt === null && runner.time - st.lastShove < 0.5) ||
      performance.now() < st.pushBannerUntil;
    if (showPush) put("push", performance.now() < st.pushBannerUntil ? st.pushBannerText : "Shoved");
    pushEl.classList.toggle("on", showPush);

    const sLine = activeCourse
      ? `${activeCourse.name}: ${describeCourse(activeCourse)}, asked ${activeCourse.speed_mps.toFixed(1)} m/s`
      : `${cap1(describeChallenge(challenge))}, grip ${challenge.grip.toFixed(2)}, asked ${challenge.speed_mps.toFixed(1)} m/s`;
    put("scenarioLine", sLine);

    const ctEl = $("courseTelemetry");
    if (activeCourse && activeCourseWorld) {
      const x = body.data.qpos[0];
      const pInfo = activeCourseWorld.pieceAt(x);
      const gInfo = activeCourseWorld.gripAt(x);
      const pieceText = pInfo
        ? `Piece ${pInfo.index + 1} of ${activeCourse.pieces.length}: ${pieceShortLabel(activeCourse.pieces[pInfo.index])}`
        : x < activeCourseWorld.startPad
          ? "Start pad"
          : "Finish pad";
      const patchText = gInfo.onPatch
        ? `, on ${gInfo.patch?.label ? gInfo.patch.label + " " : ""}patch (grip ${Number(gInfo.grip.toFixed(2))})`
        : "";
      ctEl.hidden = false;
      put("courseTelemetry", pieceText + patchText);
      st.courseBuilder.setRobotX(x);
    } else {
      ctEl.hidden = true;
    }

    put("headline", head);
    $("headline").dataset.tone = headTone;
    put("subline", sub);

    const far = Math.max(0, dist);
    const scale = st.goalX ?? Math.max(4, Math.ceil(far + 1));
    if (st.goalX === null) put("endLbl", `Open ground, ${scale} m`);
    const w = Math.max(0, $("trk").clientWidth - 14);
    const k = Math.max(0, Math.min(1, dist / scale));
    $("tokA").style.left = `${k * w}px`;
    $("fillA").style.width = `${k * w}px`;
    $("tokA").dataset.s = st.verdict || st.timedOutAt !== null ? "fell" : st.finishedAt !== null ? "done" : "";

    const isFinal =
      Boolean(st.verdict && st.stopOnFail) ||
      st.finishedAt !== null ||
      st.timedOutAt !== null ||
      Boolean(st.script && st.script.matched !== null);
    if (isFinal && !cache.get("announced")) {
      cache.set("announced", "1");
      $("announce").textContent = `${head}. ${sub}`;
    }
    if (!st.running && $("run").textContent !== st.runLabel) {
      $("run").textContent = st.runLabel;
      $("run").dataset.on = "false";
    }
  }

  return { paintScenario, paintUi, clearAnnounced };
}
