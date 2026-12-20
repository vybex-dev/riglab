// Crash log UI (list, inspect, replay, rerun, import/export, course regression, and cloud training) for Simulator.
import type { Challenge } from "./challenge.ts";
import type { Course } from "./course.ts";
import type { Verdict } from "./fallDetector.ts";
import {
  REASON_TEXT,
  describeCrash,
  describeRecord,
  downloadText,
  type CrashRecord,
  type Frame,
} from "./crashLog.ts";
import {
  downloadRegressionReport,
  regressionReportText,
  renderRegressionResults,
  runCourseRegression,
  type RegressionReport,
} from "./courseRegression.ts";
import { mountCloudTrain } from "./cloudTrain.ts";
import { $ } from "./challengeControls.ts";
import { buildQuery, copyText } from "./shareLink.ts";
import { shareHref } from "./shareConfig.ts";
import type { CrashStore } from "./shell.ts";

export type PolicyVersion = { id: string; label: string; file: string; card?: string };
export type ReplayState = { frames: Frame[]; startedAt: number; rate: number; label: string };
export type ScriptState = {
  record: CrashRecord;
  shoveIdx: number;
  speedIdx: number;
  matched: boolean | null;
  regression?: boolean;
};

export type CrashUiDeps = {
  versions: PolicyVersion[];
  policySel: HTMLSelectElement;
  crashes: CrashStore;
  routeHref: (search?: string) => string;
  onOpenCompare: () => void;
  getCurrentPolicy: () => PolicyVersion;
  loadPolicy: (v: PolicyVersion) => Promise<void>;
  getChallenge: () => Challenge;
  getActiveCourse: () => Course | null;
  loadChallenge: (input: unknown) => Promise<void>;
  loadCourse: (input: unknown) => Promise<void>;
  setRunning: (on: boolean) => void;
  isRunning: () => boolean;
  idle: () => Promise<void>;
  lockControls: () => void;
  setScript: (s: ScriptState | null) => void;
  setReplay: (r: ReplayState | null) => void;
  clearVerdictState: () => void;
  getRunSnapshot: () => {
    verdict: Verdict | null;
    finishedAt: number | null;
    timedOutAt: number | null;
    x: number;
    time: number;
  };
  setRegressionRunning: (on: boolean) => void;
  isRegressionRunning: () => boolean;
};

const cap1 = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const courseKey = (c: Course) => JSON.stringify({ ...c, name: "", note: "", speed_mps: 0 });

export function initChallengeCrashUi(deps: CrashUiDeps) {
  const crashList = $<HTMLSelectElement>("crashList");
  let lastRegression: RegressionReport | null = null;

  const selectedCrash = () => deps.crashes.list().find((c) => c.id === crashList.value) ?? null;

  const cloudTrain = mountCloudTrain({
    report: () => ({ crashes: deps.crashes.list() }),
    removeSent: (sent) => {
      const gone = new Set(sent.map((c) => c.id));
      deps.crashes.save(deps.crashes.list().filter((c) => !gone.has(c.id)));
      renderCrashList();
    },
    restore: (records) => {
      const current = deps.crashes.list();
      const have = new Set(current.map((c) => c.id));
      deps.crashes.save([...records.filter((r) => !have.has(r.id)), ...current]);
      renderCrashList();
    },
    onOpenCompare: deps.onOpenCompare,
  });

  function showCrashInfo() {
    const c = selectedCrash();
    if (!c) {
      $("crashInfo").textContent =
        "No crashes saved on this device yet. Make the robot fall and it will appear here.";
      return;
    }
    if (c.course_report) {
      const rep = c.course_report;
      $("crashInfo").textContent =
        `${rep.cause_line}\n` +
        `Triage: ${rep.triage.kind} — ${rep.triage.why}\n` +
        `${c.policy.label} | seed ${c.course?.seed ?? c.challenge.seed} | ${c.shoves.length} shove(s) | x = ${c.position.x.toFixed(2)} m | ${new Date(c.created).toLocaleString()}`;
      return;
    }
    $("crashInfo").textContent =
      `${cap1(REASON_TEXT[c.reason])}. ${c.detail}\n` +
      `${c.policy.label} | seed ${c.challenge.seed} | ${c.shoves.length} shove(s) | x = ${c.position.x.toFixed(2)} m | ${new Date(c.created).toLocaleString()}`;
  }

  function renderCrashList(select?: string) {
    const crashes = deps.crashes.list();
    const keep = select ?? crashList.value;
    crashList.replaceChildren();
    crashes.forEach((c, i) =>
      crashList.add(new Option(`#${crashes.length - i}   ${describeRecord(c)} at ${c.time.toFixed(1)} s`, c.id)),
    );
    if (crashes.some((c) => c.id === keep)) crashList.value = keep;
    else if (crashes.length) crashList.selectedIndex = 0;
    $("crashCount").textContent = crashes.length ? `${crashes.length} saved` : "0 saved";
    cloudTrain.setFalls(crashes.length);
    const empty = crashes.length === 0;
    crashList.hidden = empty;
    $<HTMLButtonElement>("watchCrash").disabled = empty;
    $<HTMLButtonElement>("rerunCrash").disabled = empty;
    $<HTMLButtonElement>("deleteCrash").disabled = empty;
    $<HTMLButtonElement>("copyCrashLink").disabled = empty;
    $<HTMLButtonElement>("exportCrashes").disabled = empty;
    $<HTMLButtonElement>("clearCrashes").disabled = empty;
    showCrashInfo();
  }

  async function watchCrash() {
    const c = selectedCrash();
    if (!c || !c.last2s.length) return;
    deps.setRunning(false);
    await deps.idle();
    const activeCourse = deps.getActiveCourse();
    const challenge = deps.getChallenge();
    if (c.course) {
      if (!activeCourse || courseKey(activeCourse) !== courseKey(c.course)) await deps.loadCourse(c.course);
    } else if (
      activeCourse !== null ||
      challenge.ground !== c.challenge.ground ||
      JSON.stringify({ ...challenge, speed_mps: 0, note: "" }) !==
        JSON.stringify({ ...c.challenge, speed_mps: 0, note: "" })
    ) {
      await deps.loadChallenge(c.challenge);
    }
    deps.setScript(null);
    deps.clearVerdictState();
    deps.setReplay({
      frames: c.last2s,
      startedAt: performance.now(),
      rate: $<HTMLInputElement>("slowmo").checked ? 0.25 : 1,
      label: describeCrash(c),
    });
    deps.lockControls();
  }

  async function rerunCrash() {
    const c = selectedCrash();
    if (!c) return;
    const version = deps.versions.find((v) => v.id === c.policy.id);
    if (!version) {
      $("crashInfo").textContent =
        `This crash was made with policy "${c.policy.id}", which is not in this app's policy list, so it cannot be re-run.`;
      return;
    }
    deps.setRunning(false);
    await deps.idle();
    if (deps.getCurrentPolicy().id !== version.id) {
      await deps.loadPolicy(version);
      deps.policySel.value = version.id;
    }
    if (c.course) await deps.loadCourse(c.course);
    else await deps.loadChallenge(c.challenge);
    deps.setScript({ record: c, shoveIdx: 0, speedIdx: 0, matched: null });
    deps.lockControls();
    deps.setRunning(true);
  }

  // A link to the ground (or course) and policy of the selected fall. Shoves are not in it, so it
  // sets up the same scene; "Re-run" replays the shoves too.
  async function copyCrashLink() {
    const c = selectedCrash();
    if (!c) return;
    const knownPolicy = deps.versions.some((v) => v.id === c.policy.id);
    const query = c.course
      ? buildQuery({ course: c.course, policy: knownPolicy ? c.policy.id : undefined })
      : buildQuery({ challenge: c.challenge, unclamped: true, policy: knownPolicy ? c.policy.id : undefined });
    const ok = await copyText(shareHref("challenge", query, `${location.origin}${deps.routeHref(query)}`));
    $("crashInfo").textContent = ok
      ? "Link copied. It opens the same ground and policy; the shoves are not in the link."
      : "Your browser blocked copying.";
    window.setTimeout(showCrashInfo, 2500);
  }

  crashList.onchange = showCrashInfo;
  $("copyCrashLink").onclick = () => void copyCrashLink();
  $("watchCrash").onclick = () => void watchCrash();
  $("rerunCrash").onclick = () => void rerunCrash();
  $("rerunCourseCrashes").onclick = async () => {
    if (deps.isRegressionRunning()) return;
    const crashes = deps.crashes.list();
    if (!crashes.some((c) => Boolean(c.course))) {
      $("regressionStatus").textContent = "There are no course crashes saved.";
      $("regressionPanel").hidden = true;
      return;
    }
    const btn = $<HTMLButtonElement>("rerunCourseCrashes");
    const activeCourse = deps.getActiveCourse();
    const prevCourse = activeCourse ? (JSON.parse(JSON.stringify(activeCourse)) as Course) : null;
    const prevChallenge = { ...deps.getChallenge() };
    deps.setRegressionRunning(true);
    btn.disabled = true;
    cloudTrain.setBlocked("Wait for the course re-run to finish.");
    $("regressionPanel").hidden = true;
    try {
      const report = await runCourseRegression(crashes, {
        getPolicy: () => {
          const p = deps.getCurrentPolicy();
          return { id: p.id, label: p.label };
        },
        onProgress: (text) => {
          $("regressionStatus").textContent = text;
        },
        runOneCourseCrash: async (rec) => {
          deps.setRunning(false);
          await deps.idle();
          await deps.loadCourse(rec.course!);
          deps.setScript({ record: rec, shoveIdx: 0, speedIdx: 0, matched: null, regression: true });
          deps.lockControls();
          deps.setRunning(true);
          while (deps.isRunning()) await new Promise((r) => setTimeout(r, 30));
          await deps.idle();
          return deps.getRunSnapshot();
        },
      });
      if (report) {
        lastRegression = report;
        $("regressionStatus").textContent = "";
        $("regressionPanel").hidden = false;
        renderRegressionResults(report, $("regressionTableWrap"), $("regressionSummary"));
      }
    } finally {
      deps.setRegressionRunning(false);
      cloudTrain.setBlocked("");
      deps.setScript(null);
      if (prevCourse) await deps.loadCourse(prevCourse);
      else await deps.loadChallenge(prevChallenge);
      deps.lockControls();
      btn.disabled = false;
    }
  };
  $("regressionCopy").onclick = () => {
    if (lastRegression) void navigator.clipboard?.writeText(regressionReportText(lastRegression));
  };
  $("regressionDownload").onclick = () => {
    if (lastRegression) downloadRegressionReport(lastRegression);
  };
  $("deleteCrash").onclick = () => {
    const id = crashList.value;
    deps.crashes.save(deps.crashes.list().filter((c) => c.id !== id));
    renderCrashList();
  };
  $("clearCrashes").onclick = () => {
    const crashes = deps.crashes.list();
    if (crashes.length && confirm(`Delete all ${crashes.length} saved crashes from this device?`)) {
      deps.crashes.clear();
      renderCrashList();
    }
  };
  $("exportCrashes").onclick = () => {
    const crashes = deps.crashes.list();
    if (crashes.length) downloadText("riglab_crashes.json", deps.crashes.exportText());
  };
  const importFile = $<HTMLInputElement>("importFile");
  $("importCrashes").onclick = () => importFile.click();
  importFile.onchange = async () => {
    const file = importFile.files?.[0];
    if (!file) return;
    try {
      const { records, skipped } = deps.crashes.parseImport(await file.text());
      const crashes = deps.crashes.list();
      const have = new Set(crashes.map((c) => c.id));
      const fresh = records.filter((r) => !have.has(r.id));
      deps.crashes.save([...fresh, ...crashes]);
      renderCrashList();
      $("crashInfo").textContent =
        `Imported ${fresh.length} crash(es)` + (skipped ? `, skipped ${skipped} that were not valid` : "") + ".";
    } catch {
      $("crashInfo").textContent = "That file is not a riglab crash export.";
    }
    importFile.value = "";
  };

  renderCrashList();
  return { renderCrashList, watchCrash, rerunCrash, dispose: () => cloudTrain.dispose?.() };
}
