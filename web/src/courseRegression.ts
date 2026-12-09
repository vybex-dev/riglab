// Re-run all saved course crashes sequentially against the selected policy at up to 8x speed.
//
// Follows the sequential runner pattern of compare.ts ("Run all scenarios") without
// altering compare.ts, and renders a results table with Copy / Download JSON actions.
import { describeCourse, type Course } from "./course.ts";
import { REASON_TEXT, downloadText, type CrashRecord } from "./crashLog.ts";
import type { Verdict } from "./fallDetector.ts";

export const REGRESSION_RATE = 8;

export type RegressionOutcome = "passed" | "fell" | "timed_out";

export type RegressionRow = {
  crashId: string;
  courseName: string;
  courseSummary: string;
  course: Course;
  was: { reason: string; x: number; time: number };
  now: { outcome: RegressionOutcome; reason: string | null; x: number; time: number };
  status: string;
};

export type RegressionReport = {
  schema: 1;
  app: "riglab-course-regression";
  created: string;
  policy: { id: string; label: string };
  totals: { total: number; passed: number; fell: number; timed_out: number };
  rows: RegressionRow[];
};

export type RegressionHooks = {
  getPolicy: () => { id: string; label: string };
  runOneCourseCrash: (record: CrashRecord) => Promise<{
    verdict: Verdict | null;
    finishedAt: number | null;
    timedOutAt: number | null;
    x: number;
    time: number;
  }>;
  onProgress: (text: string) => void;
};

/** Run every saved crash that carries a course, one after another, returning null if none exist. */
export async function runCourseRegression(
  crashes: CrashRecord[],
  hooks: RegressionHooks,
): Promise<RegressionReport | null> {
  const targets = crashes.filter((c): c is CrashRecord & { course: Course } => Boolean(c.course));
  if (targets.length === 0) return null;

  const rows: RegressionRow[] = [];
  let passed = 0;
  let fell = 0;
  let timedOut = 0;

  for (let i = 0; i < targets.length; i++) {
    const rec = targets[i];
    hooks.onProgress(`Re-running ${i + 1} of ${targets.length}: ${rec.course.name}...`);
    const res = await hooks.runOneCourseCrash(rec);

    let outcome: RegressionOutcome = "fell";
    let nowReason: string | null = null;
    let status = "still fails";

    if (res.finishedAt !== null && !res.verdict) {
      outcome = "passed";
      passed++;
      status = "was failing, now passes";
    } else if (res.timedOutAt !== null && !res.verdict) {
      outcome = "timed_out";
      timedOut++;
      status = "timed out";
    } else {
      outcome = "fell";
      fell++;
      nowReason = res.verdict ? REASON_TEXT[res.verdict.reason] : "fell";
      status = "still fails";
    }

    rows.push({
      crashId: rec.id,
      courseName: rec.course.name,
      courseSummary: describeCourse(rec.course),
      course: rec.course,
      was: {
        reason: REASON_TEXT[rec.reason],
        x: Number(rec.position.x.toFixed(2)),
        time: Number(rec.time.toFixed(1)),
      },
      now: {
        outcome,
        reason: nowReason,
        x: Number(res.x.toFixed(2)),
        time: Number(res.time.toFixed(1)),
      },
      status,
    });
  }

  return {
    schema: 1,
    app: "riglab-course-regression",
    created: new Date().toISOString(),
    policy: hooks.getPolicy(),
    totals: { total: rows.length, passed, fell, timed_out: timedOut },
    rows,
  };
}

/** Render the regression results table into the given container elements. */
export function renderRegressionResults(
  report: RegressionReport,
  tableWrap: HTMLElement,
  summaryEl: HTMLElement,
) {
  const { total, passed, fell, timed_out } = report.totals;
  summaryEl.textContent = `${report.policy.label}: ${passed}/${total} passed, ${fell} fell, ${timed_out} timed out`;

  const table = document.createElement("table");
  table.className = "reg-table";

  const thead = document.createElement("thead");
  const hrow = document.createElement("tr");
  for (const col of ["Crash", "Course", "Was", "Now"]) {
    const th = document.createElement("th");
    th.textContent = col;
    hrow.append(th);
  }
  thead.append(hrow);
  table.append(thead);

  const tbody = document.createElement("tbody");
  for (const r of report.rows) {
    const tr = document.createElement("tr");

    const tdCrash = document.createElement("td");
    tdCrash.textContent = r.crashId.slice(0, 11);

    const tdCourse = document.createElement("td");
    tdCourse.textContent = r.courseName;
    tdCourse.title = r.courseSummary;

    const tdWas = document.createElement("td");
    tdWas.textContent = `${r.was.reason} @ ${r.was.x.toFixed(1)} m`;

    const tdNow = document.createElement("td");
    if (r.now.outcome === "passed") {
      tdNow.className = "reg-pass";
      tdNow.textContent = `passed (${r.now.time.toFixed(1)} s)`;
    } else if (r.now.outcome === "timed_out") {
      tdNow.className = "reg-fail";
      tdNow.textContent = `timed out @ ${r.now.x.toFixed(1)} m`;
    } else {
      tdNow.className = "reg-fail";
      tdNow.textContent = `${r.now.reason ?? "fell"} @ ${r.now.x.toFixed(1)} m`;
    }

    tr.append(tdCrash, tdCourse, tdWas, tdNow);
    tbody.append(tr);
  }
  table.append(tbody);
  tableWrap.replaceChildren(table);
}

export function regressionReportText(report: RegressionReport): string {
  return JSON.stringify(report, null, 2);
}

export function downloadRegressionReport(report: RegressionReport) {
  downloadText(`riglab_course_regression_${report.policy.id}.json`, regressionReportText(report));
}
