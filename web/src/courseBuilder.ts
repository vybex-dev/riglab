// Left-rail Course Builder panel on the Challenge page.
//
// Manages saved courses + presets, piece/patch editing with trained-range badges and
// sane-limit clamping, live profile canvas preview from courseHeights(), and JSON I/O.
// Never imports MuJoCo; communicates with challenge_run.ts via callbacks.
import {
  COURSE_PRESETS,
  COURSE_SANE,
  COURSE_TRAINED,
  DEFAULT_COURSE,
  challengeToCourse,
  cleanCourse,
  courseEndM,
  defaultPiece,
  loadSavedCourses,
  saveCourses,
  type Course,
  type Patch,
  type Piece,
  type PieceType,
} from "./course.ts";
import {
  CELL,
  X_START,
  courseHeights,
  courseSlabs,
  layoutCourse,
} from "./courseGround.ts";
import type { Challenge } from "./challenge.ts";
import { askCourseAi, courseFromAnswer } from "./aiCourse.ts";
import { downloadText } from "./crashLog.ts";

export type CourseBuilderOptions = {
  onLoadCourse: (course: Course) => Promise<void> | void;
  onExitCourse: () => Promise<void> | void;
  getCurrentChallenge: () => Challenge;
};

const WET_LEVELS: { id: string; label: string; grip: number | null }[] = [
  { id: "damp", label: "damp (0.7)", grip: 0.7 },
  { id: "wet", label: "wet (0.5)", grip: 0.5 },
  { id: "very slippery", label: "very slippery (0.3)", grip: 0.3 },
  { id: "ice", label: "ice (0.1)", grip: 0.1 },
  { id: "custom", label: "custom", grip: null },
];

const PIECE_OPTIONS: { value: PieceType; label: string }[] = [
  { value: "flat", label: "Flat" },
  { value: "stairs", label: "Stairs" },
  { value: "slope", label: "Slope" },
  { value: "mountain", label: "Mountain" },
  { value: "rough", label: "Rough" },
];

const SHORT_LABEL: Record<PieceType, string> = {
  flat: "flat",
  stairs: "stairs",
  slope: "slope",
  mountain: "mtn",
  rough: "rough",
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const cloneCourse = (c: Course): Course => JSON.parse(JSON.stringify(c)) as Course;

const paintRange = (input: HTMLInputElement) => {
  const lo = Number(input.min);
  const hi = Number(input.max);
  input.style.setProperty("--p", `${hi > lo ? ((Number(input.value) - lo) / (hi - lo)) * 100 : 0}%`);
};

function wetLevelFor(patch: Patch): string {
  if (patch.label && WET_LEVELS.some((w) => w.id === patch.label && w.grip === patch.grip)) {
    return patch.label;
  }
  const byGrip = WET_LEVELS.find((w) => w.grip !== null && Math.abs(w.grip - patch.grip) < 1e-6);
  return byGrip ? byGrip.id : "custom";
}

function makeRangeRow(
  labelText: string,
  value: number,
  sane: readonly [number, number],
  trained: readonly [number, number] | null,
  step: number,
  digits: number,
  unit: string,
  onDrag: (v: number) => void,
  onCommit: (v: number) => void,
): HTMLElement {
  const row = document.createElement("div");
  row.className = "f";
  const label = document.createElement("label");
  label.textContent = labelText;
  const out = document.createElement("output");
  const input = document.createElement("input");
  input.type = "range";
  input.min = String(sane[0]);
  input.max = String(sane[1]);
  input.step = String(step);
  input.value = String(value);

  const sync = (v: number) => {
    out.textContent = v.toFixed(digits) + unit;
    const isOut = trained !== null && (v < trained[0] - 1e-9 || v > trained[1] + 1e-9);
    label.classList.toggle("outside", isOut);
    paintRange(input);
  };
  sync(value);

  input.oninput = () => {
    const v = Number(input.value);
    sync(v);
    onDrag(v);
  };
  input.onchange = () => onCommit(Number(input.value));
  row.append(label, out, input);
  return row;
}

export class CourseBuilder {
  private draft: Course = cloneCourse(COURSE_PRESETS[0]);
  private saved: Course[] = loadSavedCourses();
  private inCourseMode = false;
  private robotX = 0;
  private lastChanges: string[] = [];
  private lastOutside: string[] = [];
  /** Notes from the cleaning pass of the edit being applied right now (see setCourseState). */
  private pendingChanges: string[] = [];
  /** A message for the person (edit refused, piece shortened, load failed). Cleared by the next edit or load. */
  private notice = "";
  /** The last course that built and loaded fine. A refused or failed edit goes back to it. */
  private lastGood: Course = cloneCourse(COURSE_PRESETS[0]);
  private applying = false;
  private readonly opts: CourseBuilderOptions;

  private readonly selectEl = $<HTMLSelectElement>("courseSelect");
  private readonly nameEl = $<HTMLInputElement>("courseName");
  private readonly gripWrap = $("courseGripWrap");
  private readonly seedEl = $<HTMLInputElement>("courseSeed");
  private readonly noteEl = $<HTMLInputElement>("courseNote");
  private readonly piecesEl = $("coursePieces");
  private readonly patchesEl = $("coursePatches");
  private readonly addPieceTypeEl = $<HTMLSelectElement>("courseAddPieceType");
  private readonly addPieceBtn = $<HTMLButtonElement>("courseAddPiece");
  private readonly addPatchBtn = $<HTMLButtonElement>("courseAddPatch");
  private readonly previewEl = $<HTMLCanvasElement>("coursePreview");
  private readonly badgeEl = $("courseRangeBadge");
  private readonly changesEl = $("courseChanges");
  private readonly lengthEl = $("courseLength");
  private readonly bannerEl = $("courseModeBanner");
  private readonly deleteBtn = $<HTMLButtonElement>("courseDelete");

  constructor(opts: CourseBuilderOptions) {
    this.opts = opts;
    for (const opt of PIECE_OPTIONS) this.addPieceTypeEl.add(new Option(opt.label, opt.value));
    this.bindStaticEvents();
    $("courseAiBuild").onclick = () => void this.buildFromSentence();
    this.refreshSelect();
    this.renderAll();
  }

  private bindStaticEvents() {
    $("courseExit").onclick = () => void this.opts.onExitCourse();

    $("courseLoad").onclick = () => {
      const chosen = this.selectedFromList();
      if (chosen) void this.applyAndLoad(chosen);
    };

    $("courseNew").onclick = () => {
      void this.applyAndLoad(cloneCourse(DEFAULT_COURSE));
    };

    this.nameEl.onchange = () => {
      this.draft.name = this.nameEl.value.slice(0, 60) || DEFAULT_COURSE.name;
      if (this.inCourseMode) void this.applyAndLoad(this.draft);
    };

    this.seedEl.onchange = () => {
      this.draft.seed = Math.max(0, Math.floor(Number(this.seedEl.value) || 0));
      if (this.inCourseMode) void this.applyAndLoad(this.draft);
      else this.drawPreview();
    };

    $("courseNewSeed").onclick = () => {
      this.draft.seed = Math.floor(Math.random() * 100000);
      this.seedEl.value = String(this.draft.seed);
      if (this.inCourseMode) void this.applyAndLoad(this.draft);
      else this.drawPreview();
    };

    this.noteEl.onchange = () => {
      this.draft.note = this.noteEl.value.slice(0, 200);
      if (this.inCourseMode) void this.applyAndLoad(this.draft);
    };

    this.addPieceBtn.onclick = () => this.addPiece(this.addPieceTypeEl.value as PieceType);

    this.addPatchBtn.onclick = () => {
      if (this.draft.patches.length >= COURSE_SANE.max_patches) return;
      const layout = layoutCourse(cleanCourse(this.draft).course);
      const lastSpan = layout.spans[layout.spans.length - 1];
      const start = Math.round((lastSpan.x0 + 0.3) / CELL) * CELL;
      this.draft.patches.push({
        start_m: Number(start.toFixed(1)),
        length_m: 2.4,
        grip: 0.5,
        label: "wet",
      });
      void this.applyAndLoad(this.draft);
    };

    $("courseSave").onclick = () => {
      const cleaned = cleanCourse(this.draft).course;
      const idx = this.saved.findIndex((c) => c.name === cleaned.name);
      const next = [...this.saved];
      if (idx >= 0) next[idx] = cloneCourse(cleaned);
      else next.unshift(cloneCourse(cleaned));
      this.saved = saveCourses(next);
      this.refreshSelect(`saved:${cleaned.name}`);
      this.syncDeleteButton();
    };

    $("courseExport").onclick = () => {
      const cleaned = cleanCourse(this.draft).course;
      downloadText("riglab_course.json", JSON.stringify(cleaned, null, 2));
    };

    const importInput = $<HTMLInputElement>("courseImportFile");
    $("courseImport").onclick = () => importInput.click();
    importInput.onchange = async () => {
      const file = importInput.files?.[0];
      if (!file) return;
      try {
        const raw = JSON.parse(await file.text()) as unknown;
        await this.applyAndLoad(raw);
      } catch {
        this.changesEl.className = "note err";
        this.changesEl.textContent = "That file is not valid course JSON.";
      }
      importInput.value = "";
    };

    $("courseCopy").onclick = () => {
      const cleaned = cleanCourse(this.draft).course;
      void navigator.clipboard?.writeText(JSON.stringify(cleaned, null, 2));
    };

    this.deleteBtn.onclick = () => {
      const val = this.selectEl.value;
      if (!val.startsWith("saved:")) return;
      const name = val.slice(6);
      this.saved = saveCourses(this.saved.filter((c) => c.name !== name));
      this.refreshSelect();
      this.syncDeleteButton();
    };

    $("courseFromChallenge").onclick = () => {
      const course = challengeToCourse(this.opts.getCurrentChallenge());
      void this.applyAndLoad(course);
    };

    this.selectEl.onchange = () => this.syncDeleteButton();
  }

  /**
   * Add a piece at the end. Rough and flat pieces can be any length, so if the default does not fit they are
   * shortened to the space that is left. Anything else that does not fit is refused with the reason,
   * instead of being added and then silently dropped.
   */
  private addPiece(type: PieceType) {
    if (this.draft.pieces.length >= COURSE_SANE.max_pieces) return;
    const piece = defaultPiece(type);
    const max = COURSE_SANE.max_course_m;
    const fits = () => courseEndM([...this.draft.pieces, piece]) <= max + 1e-9;
    let notice = "";
    if ((piece.type === "rough" || piece.type === "flat") && !fits()) {
      const min = piece.type === "rough" ? COURSE_SANE.rough_length_m[0] : COURSE_SANE.flat_length_m[0];
      while (piece.length_m > min + 1e-9 && !fits()) piece.length_m = Math.max(min, piece.length_m - 0.5);
      if (fits()) notice = `The new ${type} piece was shortened to ${piece.length_m} m to fit the ${max} m course limit.`;
    }
    if (!fits()) {
      const label = PIECE_OPTIONS.find((o) => o.value === type)?.label.toLowerCase() ?? type;
      this.notice = `No room for another ${label} piece: the course would be ${courseEndM([...this.draft.pieces, piece])} m long (limit ${max} m). Shorten or remove a piece first.`;
      this.renderBadgeAndChanges();
      return;
    }
    this.draft.pieces.push(piece);
    void this.applyAndLoad(this.draft, { guard: true, notice });
  }

  private selectedFromList(): Course | null {
    const val = this.selectEl.value;
    if (val.startsWith("preset:")) {
      const i = Number(val.slice(7));
      return COURSE_PRESETS[i] ? cloneCourse(COURSE_PRESETS[i]) : null;
    }
    if (val.startsWith("saved:")) {
      const name = val.slice(6);
      const found = this.saved.find((c) => c.name === name);
      return found ? cloneCourse(found) : null;
    }
    return null;
  }

  private refreshSelect(selectVal?: string) {
    const prev = selectVal ?? this.selectEl.value;
    this.selectEl.replaceChildren();
    if (this.saved.length) {
      const grpSaved = document.createElement("optgroup");
      grpSaved.label = "Saved courses";
      for (const c of this.saved) grpSaved.append(new Option(c.name, `saved:${c.name}`));
      this.selectEl.append(grpSaved);
    }
    const grpPresets = document.createElement("optgroup");
    grpPresets.label = "Course presets";
    COURSE_PRESETS.forEach((c, i) => grpPresets.append(new Option(c.name, `preset:${i}`)));
    this.selectEl.append(grpPresets);
    if (prev && Array.from(this.selectEl.options).some((o) => o.value === prev)) {
      this.selectEl.value = prev;
    }
    this.syncDeleteButton();
  }

  private syncDeleteButton() {
    this.deleteBtn.disabled = !this.selectEl.value.startsWith("saved:");
  }

  /**
   * Clean `raw`, then build and load it.
   * `guard` is for edits made in this panel (sliders, type, add): if the edit would push the course past
   * its length or piece limit, cleanCourse would throw the LAST pieces away, which loses the person's
   * work and, until now, did it without a word. With `guard` the edit is refused and the previous
   * course comes back. Loads (preset, import, saved) are not refused; they are trimmed and say so.
   */
  private async applyAndLoad(raw: unknown, opts: { guard?: boolean; notice?: string } = {}) {
    const cleaned = cleanCourse(raw);
    this.notice = opts.notice ?? "";
    if (opts.guard && cleaned.limitHit) {
      const tooLong = courseEndM(this.draft.pieces) > COURSE_SANE.max_course_m + 1e-9;
      this.notice = tooLong
        ? `That change would make the course ${courseEndM(this.draft.pieces)} m long (limit ${COURSE_SANE.max_course_m} m), so it was not applied. Shorten or remove a piece first.`
        : `A course can have at most ${COURSE_SANE.max_pieces} pieces, so that change was not applied.`;
      this.draft = cloneCourse(this.lastGood);
      this.renderAll();
      return;
    }
    this.draft = cloneCourse(cleaned.course);
    this.lastChanges = cleaned.changes;
    this.lastOutside = cleaned.outside;
    this.pendingChanges = cleaned.changes;
    this.applying = true;
    try {
      await this.opts.onLoadCourse(this.draft);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      this.notice = `Could not build that course (${why}). The previous course is still loaded.`;
      this.draft = cloneCourse(this.lastGood);
      this.renderAll();
    } finally {
      this.applying = false;
      this.pendingChanges = [];
    }
  }

  private async buildFromSentence() {
    const text = $<HTMLTextAreaElement>("courseAiText").value.trim();
    const button = $<HTMLButtonElement>("courseAiBuild");
    const out = $("courseAiResult");
    if (!text) return void (out.textContent = "Type a sentence first.");
    button.disabled = true;
    out.textContent = "Building\u2026";
    try {
      const answer = await askCourseAi(text);
      const lines = [
        ...answer.approximated.map((s) => `Approximated: ${s}`),
        ...answer.unsupported.map((s) => `Not built: ${s}`),
      ];
      if (answer.pieces.length || answer.blocks?.length) {
        const { course, changes } = courseFromAnswer(answer, text);
        await this.applyAndLoad(course);
        lines.unshift(course.blocks
          ? `Built a custom design (${course.blocks.length} blocks). Outside the training range, so the robot may fall. Tall obstacles are steered around.`
          : `Built: ${course.pieces.map((p) => p.type).join(" \u2192 ")}`);
        lines.push(...changes);
      } else lines.unshift("Nothing here can be built yet. The course is unchanged.");
      out.textContent = lines.join("\n");
    } catch (err) {
      out.textContent = err instanceof Error ? err.message : "Could not reach the AI service.";
    } finally {
      button.disabled = false;
    }
  }

  /** Sync panel state when a course is loaded externally (or after cleaning). */
  setCourseState(course: Course | null, changes: string[] = [], outside: string[] = []) {
    this.inCourseMode = course !== null;
    this.bannerEl.hidden = !this.inCourseMode;
    if (course) {
      this.draft = cloneCourse(course);
      this.lastGood = cloneCourse(course);
      // The course reaching us here was already cleaned once by applyAndLoad(), so cleaning it again finds
      // nothing to report. Keep the first pass's notes ("dropped piece 5 (rough) past the course limit"),
      // or the person never learns why a piece did not appear.
      this.lastChanges = [...new Set([...this.pendingChanges, ...changes])];
      this.lastOutside = outside;
      if (!this.applying) this.notice = "";
    }
    this.renderAll();
  }

  /** Update the draft's forward speed when the stage's speed slider changes live. */
  setSpeed(speedMps: number) {
    this.draft.speed_mps = speedMps;
    const cleaned = cleanCourse(this.draft);
    this.lastOutside = cleaned.outside;
    this.renderBadgeAndChanges();
  }

  /** Update the robot's position dot on the profile preview canvas. */
  setRobotX(x: number) {
    if (Math.abs(x - this.robotX) < 0.02) return;
    this.robotX = x;
    this.drawPreview();
  }

  private renderAll() {
    this.nameEl.value = this.draft.name;
    this.seedEl.value = String(this.draft.seed);
    this.noteEl.value = this.draft.note;

    this.gripWrap.replaceChildren(
      makeRangeRow(
        "Base grip",
        this.draft.grip,
        COURSE_SANE.grip,
        COURSE_TRAINED.grip,
        0.05,
        2,
        "",
        (v) => {
          this.draft.grip = v;
          this.drawPreview();
        },
        (v) => {
          this.draft.grip = v;
          void this.applyAndLoad(this.draft);
        },
      ),
    );

    this.renderPieces();
    this.renderPatches();
    this.renderBadgeAndChanges();
    this.drawPreview();
  }

  private renderPieces() {
    this.piecesEl.replaceChildren();
    this.addPieceBtn.disabled = this.draft.pieces.length >= COURSE_SANE.max_pieces;

    this.draft.pieces.forEach((piece, index) => {
      const card = document.createElement("div");
      card.className = "course-card";

      const head = document.createElement("div");
      head.className = "course-card-hd";

      const num = document.createElement("span");
      num.className = "course-idx";
      num.textContent = `#${index + 1}`;

      const typeSel = document.createElement("select");
      typeSel.setAttribute("aria-label", `Piece ${index + 1} type`);
      for (const opt of PIECE_OPTIONS) typeSel.add(new Option(opt.label, opt.value));
      typeSel.value = piece.type;
      typeSel.onchange = () => {
        this.draft.pieces[index] = defaultPiece(typeSel.value as PieceType);
        void this.applyAndLoad(this.draft, { guard: true });
      };

      head.append(num, typeSel);

      if (piece.type === "stairs" || piece.type === "slope") {
        const dirSel = document.createElement("select");
        dirSel.setAttribute("aria-label", `Piece ${index + 1} direction`);
        dirSel.add(new Option("Up", "up"));
        dirSel.add(new Option("Down", "down"));
        dirSel.value = piece.direction;
        dirSel.onchange = () => {
          (piece as { direction: "up" | "down" }).direction = dirSel.value === "down" ? "down" : "up";
          void this.applyAndLoad(this.draft, { guard: true });
        };
        head.append(dirSel);
      }

      const actions = document.createElement("div");
      actions.className = "course-mini-btns";

      const upBtn = document.createElement("button");
      upBtn.type = "button";
      upBtn.className = "btn sm";
      upBtn.textContent = "\u2191";
      upBtn.title = "Move up";
      upBtn.disabled = index === 0;
      upBtn.onclick = () => {
        const tmp = this.draft.pieces[index - 1];
        this.draft.pieces[index - 1] = this.draft.pieces[index];
        this.draft.pieces[index] = tmp;
        void this.applyAndLoad(this.draft);
      };

      const downBtn = document.createElement("button");
      downBtn.type = "button";
      downBtn.className = "btn sm";
      downBtn.textContent = "\u2193";
      downBtn.title = "Move down";
      downBtn.disabled = index === this.draft.pieces.length - 1;
      downBtn.onclick = () => {
        const tmp = this.draft.pieces[index + 1];
        this.draft.pieces[index + 1] = this.draft.pieces[index];
        this.draft.pieces[index] = tmp;
        void this.applyAndLoad(this.draft);
      };

      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "btn sm";
      rmBtn.textContent = "\u00d7";
      rmBtn.title = "Remove piece";
      rmBtn.disabled = this.draft.pieces.length <= 1;
      rmBtn.onclick = () => {
        this.draft.pieces.splice(index, 1);
        void this.applyAndLoad(this.draft);
      };

      actions.append(upBtn, downBtn, rmBtn);
      head.append(actions);
      card.append(head);

      const sliders = document.createElement("div");
      sliders.className = "stack";
      this.appendPieceSliders(sliders, piece);
      card.append(sliders);
      this.piecesEl.append(card);
    });
  }

  private appendPieceSliders(container: HTMLElement, piece: Piece) {
    const commit = () => void this.applyAndLoad(this.draft, { guard: true });
    const preview = () => this.drawPreview();

    if (piece.type === "flat") {
      container.append(
        makeRangeRow(
          "Length",
          piece.length_m,
          COURSE_SANE.flat_length_m,
          null,
          0.5,
          1,
          " m",
          (v) => {
            piece.length_m = v;
            preview();
          },
          commit,
        ),
      );
    } else if (piece.type === "rough") {
      container.append(
        makeRangeRow(
          "Length",
          piece.length_m,
          COURSE_SANE.rough_length_m,
          null,
          0.5,
          1,
          " m",
          (v) => {
            piece.length_m = v;
            preview();
          },
          commit,
        ),
        makeRangeRow(
          "Bump size",
          piece.rough_cm,
          COURSE_SANE.rough_cm,
          COURSE_TRAINED.rough_cm,
          0.5,
          1,
          " cm",
          (v) => {
            piece.rough_cm = v;
            preview();
          },
          commit,
        ),
      );
    } else if (piece.type === "slope") {
      container.append(
        makeRangeRow(
          "Run",
          piece.run_m,
          COURSE_SANE.run_m,
          null,
          0.5,
          1,
          " m",
          (v) => {
            piece.run_m = v;
            preview();
          },
          commit,
        ),
        makeRangeRow(
          "Steepness",
          piece.slope_deg,
          COURSE_SANE.slope_deg,
          COURSE_TRAINED.slope_deg,
          0.5,
          1,
          "\u00b0",
          (v) => {
            piece.slope_deg = v;
            preview();
          },
          commit,
        ),
      );
    } else if (piece.type === "stairs") {
      container.append(
        makeRangeRow(
          "Steps",
          piece.steps,
          COURSE_SANE.steps,
          COURSE_TRAINED.steps,
          1,
          0,
          "",
          (v) => {
            piece.steps = v;
            preview();
          },
          commit,
        ),
        makeRangeRow(
          "Stair height",
          piece.rise_cm,
          COURSE_SANE.rise_cm,
          COURSE_TRAINED.rise_cm,
          0.5,
          1,
          " cm",
          (v) => {
            piece.rise_cm = v;
            preview();
          },
          commit,
        ),
        makeRangeRow(
          "Stair depth",
          piece.tread_cm,
          COURSE_SANE.tread_cm,
          COURSE_TRAINED.tread_cm,
          1,
          0,
          " cm",
          (v) => {
            piece.tread_cm = v;
            preview();
          },
          commit,
        ),
      );
    } else if (piece.type === "mountain") {
      container.append(
        makeRangeRow(
          "Steepness",
          piece.slope_deg,
          COURSE_SANE.mountain_slope_deg,
          COURSE_TRAINED.mountain_slope_deg,
          0.5,
          1,
          "\u00b0",
          (v) => {
            piece.slope_deg = v;
            preview();
          },
          commit,
        ),
        makeRangeRow(
          "Bump size",
          piece.rough_cm,
          COURSE_SANE.rough_cm,
          COURSE_TRAINED.rough_cm,
          0.5,
          1,
          " cm",
          (v) => {
            piece.rough_cm = v;
            preview();
          },
          commit,
        ),
      );
    }
  }

  private renderPatches() {
    this.patchesEl.replaceChildren();
    this.addPatchBtn.disabled = this.draft.patches.length >= COURSE_SANE.max_patches;

    this.draft.patches.forEach((patch, index) => {
      const card = document.createElement("div");
      card.className = "course-card";

      const row1 = document.createElement("div");
      row1.className = "course-patch-grid";

      const startIn = document.createElement("input");
      startIn.type = "number";
      startIn.min = "0";
      startIn.step = "0.3";
      startIn.value = String(patch.start_m);
      startIn.title = "Start (m)";
      startIn.setAttribute("aria-label", `Patch ${index + 1} start (m)`);
      startIn.onchange = () => {
        patch.start_m = Number(startIn.value);
        void this.applyAndLoad(this.draft);
      };

      const lenIn = document.createElement("input");
      lenIn.type = "number";
      lenIn.min = "0.3";
      lenIn.step = "0.3";
      lenIn.value = String(patch.length_m);
      lenIn.title = "Length (m)";
      lenIn.setAttribute("aria-label", `Patch ${index + 1} length (m)`);
      lenIn.onchange = () => {
        patch.length_m = Number(lenIn.value);
        void this.applyAndLoad(this.draft);
      };

      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "btn sm";
      rmBtn.textContent = "\u00d7";
      rmBtn.title = "Remove patch";
      rmBtn.onclick = () => {
        this.draft.patches.splice(index, 1);
        void this.applyAndLoad(this.draft);
      };

      const lblStart = document.createElement("label");
      lblStart.className = "course-mini-lbl";
      lblStart.append("Start m", startIn);
      const lblLen = document.createElement("label");
      lblLen.className = "course-mini-lbl";
      lblLen.append("Len m", lenIn);
      row1.append(lblStart, lblLen, rmBtn);

      const row2 = document.createElement("div");
      row2.className = "row2";
      row2.style.marginTop = "6px";

      const levelSel = document.createElement("select");
      levelSel.setAttribute("aria-label", `Patch ${index + 1} wet level`);
      for (const w of WET_LEVELS) levelSel.add(new Option(w.label, w.id));
      levelSel.value = wetLevelFor(patch);

      const gripIn = document.createElement("input");
      gripIn.type = "number";
      gripIn.min = String(COURSE_SANE.grip[0]);
      gripIn.max = String(COURSE_SANE.grip[1]);
      gripIn.step = "0.05";
      gripIn.value = String(patch.grip);
      gripIn.style.maxWidth = "74px";
      gripIn.setAttribute("aria-label", `Patch ${index + 1} grip`);

      levelSel.onchange = () => {
        const chosen = WET_LEVELS.find((w) => w.id === levelSel.value);
        if (chosen && chosen.grip !== null) {
          patch.grip = chosen.grip;
          patch.label = chosen.id;
          gripIn.value = String(chosen.grip);
        } else {
          delete patch.label;
        }
        void this.applyAndLoad(this.draft);
      };

      gripIn.onchange = () => {
        patch.grip = Number(gripIn.value);
        const matched = WET_LEVELS.find((w) => w.grip !== null && Math.abs(w.grip - patch.grip) < 1e-6);
        if (matched) patch.label = matched.id;
        else delete patch.label;
        void this.applyAndLoad(this.draft);
      };

      row2.append(levelSel, gripIn);
      card.append(row1, row2);
      this.patchesEl.append(card);
    });
  }

  private renderBadgeAndChanges() {
    if (this.lastOutside.length === 0) {
      this.badgeEl.className = "course-badge ok";
      this.badgeEl.textContent = "Inside trained range";
    } else {
      this.badgeEl.className = "course-badge warn";
      this.badgeEl.textContent = `Outside trained range: ${this.lastOutside.join("; ")}`;
    }
    const parts: string[] = [];
    if (this.notice) parts.push(this.notice);
    if (this.lastChanges.length) parts.push(`Adjusted: ${this.lastChanges.join("; ")}`);
    this.changesEl.className = parts.length ? "note warn" : "note";
    this.changesEl.textContent = parts.join(" ");
  }

  /** "Course length 31.8 of 60 m": the budget that decides whether another piece fits. */
  private renderLength() {
    const end = courseEndM(this.draft.pieces);
    const max = COURSE_SANE.max_course_m;
    const over = end > max + 1e-9;
    this.lengthEl.textContent = over
      ? `Course length ${end.toFixed(1)} of ${max} m: too long, this change will not be applied`
      : `Course length ${end.toFixed(1)} of ${max} m`;
    this.lengthEl.className = over ? "note err" : end >= max * 0.9 ? "note warn" : "note";
  }

  /** Draw side-view profile from courseHeights() along the lane centre (iy = 10). */
  drawPreview() {
    this.renderLength();
    const cv = this.previewEl;
    const ctx = cv.getContext("2d");
    if (!ctx) return;

    const cleaned = cleanCourse(this.draft).course;
    const layout = layoutCourse(cleaned);
    const raw = courseHeights(cleaned, layout);
    const slabs = courseSlabs(cleaned, layout);

    const w = cv.width;
    const h = cv.height;
    ctx.clearRect(0, 0, w, h);

    const iyCenter = Math.floor(layout.ny / 2);
    const nx = layout.nx;
    const padL = 10;
    const padR = 10;
    const padT = 16;
    const padB = 14;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;

    let minZ = 0;
    let maxZ = 0.5;
    for (let ix = 0; ix < nx; ix++) {
      const z = raw[iyCenter * nx + ix];
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    for (const s of slabs) {
      minZ = Math.min(minZ, s.top, s.top1);
      maxZ = Math.max(maxZ, s.top, s.top1);
    }
    if (maxZ - minZ < 0.4) maxZ = minZ + 0.4;

    const xMin = X_START;
    const xMax = layout.xEnd;
    const toX = (x: number) => padL + ((x - xMin) / Math.max(xMax - xMin, 0.1)) * plotW;
    const toY = (z: number) => padT + (1 - (z - minZ) / (maxZ - minZ)) * plotH;

    // Shade wet patches in blue across the plot height.
    ctx.fillStyle = "rgba(47, 111, 228, 0.18)";
    for (const p of layout.patches) {
      const x0 = toX(p.start_m);
      const x1 = toX(p.start_m + p.length_m);
      ctx.fillRect(x0, padT - 4, Math.max(2, x1 - x0), plotH + 6);
    }

    // Piece boundaries and short labels.
    ctx.strokeStyle = "rgba(11, 17, 23, 0.18)";
    ctx.fillStyle = "#5d6874";
    ctx.font = "10px Archivo, sans-serif";
    ctx.lineWidth = 1;
    for (const span of layout.spans) {
      const x0 = toX(span.x0);
      ctx.beginPath();
      ctx.moveTo(x0, padT - 4);
      ctx.lineTo(x0, h - padB + 4);
      ctx.stroke();
      ctx.fillText(SHORT_LABEL[span.type], x0 + 2, 10);
    }

    // Ground curve from courseHeights at lane centre.
    ctx.strokeStyle = "#0b1117";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (let ix = 0; ix < nx; ix++) {
      const px = toX(X_START + ix * CELL);
      const py = toY(raw[iyCenter * nx + ix]);
      if (ix === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();

    // Stair step tops so stairs read clearly above the lowered height-field floor.
    if (slabs.length) {
      ctx.strokeStyle = "#4b5563";
      ctx.lineWidth = 1.4;
      for (const s of slabs) {
        ctx.beginPath();
        ctx.moveTo(toX(s.x0), toY(s.top));
        ctx.lineTo(toX(s.x1), toY(s.top1));
        ctx.stroke();
      }
    }

    // Goal flag.
    const gx = toX(layout.goalX);
    const gz = toY(layout.spans[layout.spans.length - 1].z1);
    ctx.strokeStyle = "#14804a";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(gx, gz);
    ctx.lineTo(gx, gz - 14);
    ctx.stroke();
    ctx.fillStyle = "#14804a";
    ctx.fillRect(gx, gz - 14, 7, 5);

    // Robot x dot (when in course mode).
    if (this.inCourseMode) {
      const rx = toX(Math.max(xMin, Math.min(xMax, this.robotX)));
      const rz = this.sampleHeightAt(raw, nx, iyCenter, this.robotX, slabs);
      ctx.fillStyle = "#f2600c";
      ctx.beginPath();
      ctx.arc(rx, toY(rz) - 3, 3.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  private sampleHeightAt(
    raw: Float64Array,
    nx: number,
    iy: number,
    x: number,
    slabs: ReturnType<typeof courseSlabs>,
  ): number {
    for (const s of slabs) {
      if (x >= s.x0 && x <= s.x1) return s.top + ((s.top1 - s.top) * (x - s.x0)) / Math.max(s.x1 - s.x0, 1e-9);
    }
    const ix = Math.max(0, Math.min(nx - 1, Math.round((x - X_START) / CELL)));
    return raw[iy * nx + ix];
  }
}
