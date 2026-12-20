// Terrain controls, AI prompt/photo builder, sim-to-real sliders, voice commands, and hotkeys for the Simulator page.
import {
  EXTREME_LIMITS,
  LIMITS,
  PRESETS,
  type Challenge,
  type Ground,
} from "./challenge.ts";
import { MAX_SHARE_URL, copyText, queryFor } from "./shareLink.ts";
import type { Course } from "./course.ts";
import type { CourseBuilder } from "./courseBuilder.ts";
import type { PhysicsBody } from "./physicsBody.ts";
import type { PolicyRunner } from "./policyRunner.ts";
import type { SensorPreset } from "./sensorModel.ts";
import { AiError, askAi } from "./askAi.ts";
import { challengeFromAnswer, type AiAnswer } from "./aiChallenge.ts";
import { VIEW_NAMES, type ViewName } from "./compareStage.ts";
import type { ChallengeStage } from "./challengeStage.ts";

export const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

type Slider = {
  key: keyof Challenge;
  label: string;
  grounds: Ground[];
  step: number;
  digits: number;
  unit: string;
};

const ALL: Ground[] = ["flat", "stairs", "slope", "mountain", "rough"];
const SLIDERS: Slider[] = [
  { key: "steps", label: "Number of stairs", grounds: ["stairs"], step: 1, digits: 0, unit: "" },
  { key: "rise_cm", label: "Stair height", grounds: ["stairs"], step: 0.5, digits: 1, unit: " cm" },
  { key: "tread_cm", label: "Stair depth", grounds: ["stairs"], step: 1, digits: 0, unit: " cm" },
  { key: "slope_deg", label: "Steepness", grounds: ["slope", "mountain"], step: 0.5, digits: 1, unit: "\u00b0" },
  { key: "rough_cm", label: "Bump size", grounds: ["rough", "mountain"], step: 0.5, digits: 1, unit: " cm" },
  { key: "grip", label: "Grip (1 = normal)", grounds: ALL, step: 0.05, digits: 2, unit: "" },
];

export const paintRange = (input: HTMLInputElement) => {
  const lo = Number(input.min);
  const hi = Number(input.max);
  input.style.setProperty("--p", `${hi > lo ? ((Number(input.value) - lo) / (hi - lo)) * 100 : 0}%`);
};

export type ChallengeControlsDeps = {
  stage: ChallengeStage;
  courseBuilder: CourseBuilder;
  getChallenge: () => Challenge;
  getActiveCourse: () => Course | null;
  getBody: () => PhysicsBody | undefined;
  getRunner: () => PolicyRunner | undefined;
  getUnclamped: () => boolean;
  getPolicyId: () => string;
  setUnclamped: (v: boolean) => void;
  getTurnRate: () => number;
  setTurnRate: (v: number) => void;
  setSimParams: (mass: number, motor: number) => void;
  setSensorDelaySteps: (steps: number) => void;
  setSensorPreset: (preset: SensorPreset) => void;
  setShowScan: (on: boolean) => void;
  setStopOnFail: (on: boolean) => void;
  setRate: (r: number) => void;
  onSpeedChanged: (v: number) => void;
  loadChallenge: (input: unknown, extraChanges?: string[]) => Promise<void>;
  isRoomActive: () => boolean;
  isRunning: () => boolean;
  toggleGhost: () => void;
};

export function initChallengeControls(deps: ChallengeControlsDeps) {
  let lastAiAnswer: Partial<AiAnswer> | null = null;
  let photoPreviewUrl: string | null = null;
  let massScale = 1;
  let motorScale = 1;

  const rangeOf = (key: keyof Challenge): readonly [number, number] => {
    const src = deps.getUnclamped() ? EXTREME_LIMITS : LIMITS;
    return key === "slope_deg" && deps.getChallenge().ground === "mountain"
      ? src.mountain_slope_deg
      : (src as Record<string, readonly [number, number]>)[key];
  };

  const sliderEls = new Map<
    keyof Challenge,
    { row: HTMLElement; input: HTMLInputElement; out: HTMLElement; def: Slider }
  >();
  for (const def of SLIDERS) {
    const row = document.createElement("div");
    row.className = "f";
    const label = document.createElement("label");
    label.htmlFor = "f-" + def.key;
    label.textContent = def.label;
    const out = document.createElement("output");
    const input = document.createElement("input");
    input.type = "range";
    input.id = "f-" + def.key;
    row.append(label, out, input);
    $("fields").append(row);
    sliderEls.set(def.key, { row, input, out, def });
    input.oninput = () => {
      out.textContent = Number(input.value).toFixed(def.digits) + def.unit;
      paintRange(input);
    };
    input.onchange = () => void applyFields();
  }

  const speedInput = $<HTMLInputElement>("speed");
  function syncSpeed() {
    const challenge = deps.getChallenge();
    const [, hi] = deps.getActiveCourse()
      ? [0, 1.5]
      : deps.getUnclamped()
        ? EXTREME_LIMITS.speed_mps
        : LIMITS.speed_mps;
    speedInput.min = "0";
    speedInput.max = String(hi);
    speedInput.step = "0.1";
    speedInput.value = String(challenge.speed_mps);
    $("speedV").textContent = challenge.speed_mps.toFixed(1) + " m/s";
    paintRange(speedInput);
  }
  speedInput.oninput = () => {
    const v = Number(speedInput.value);
    const challenge = deps.getChallenge();
    const course = deps.getActiveCourse();
    challenge.speed_mps = v;
    if (course) {
      course.speed_mps = v;
      deps.courseBuilder.setSpeed(v);
    }
    syncSpeed();
    const runner = deps.getRunner();
    if (runner) runner.command[0] = v;
    deps.onSpeedChanged(v);
    $<HTMLTextAreaElement>("json").value = JSON.stringify(course ?? challenge);
  };

  const turnInput = $<HTMLInputElement>("turn");
  function syncTurn() {
    const tr = deps.getTurnRate();
    turnInput.value = String(tr);
    $("turnV").textContent = `${tr.toFixed(1)} rad/s`;
    paintRange(turnInput);
  }
  syncTurn();
  turnInput.oninput = () => {
    const tr = Number(turnInput.value);
    deps.setTurnRate(tr);
    syncTurn();
    const runner = deps.getRunner();
    if (runner) runner.command[2] = tr;
  };

  const presetSel = $<HTMLSelectElement>("preset");
  Object.keys(PRESETS).forEach((name) => presetSel.add(new Option(name, name)));
  presetSel.add(new Option("Custom", "__custom"));
  const sameGround = (a: Challenge, b: Challenge) =>
    (Object.keys(a) as (keyof Challenge)[]).every(
      (k) => k === "speed_mps" || k === "note" || a[k] === b[k],
    );

  function showChallenge(changes: string[] = []) {
    const challenge = deps.getChallenge();
    const unclamped = deps.getUnclamped();
    document
      .querySelectorAll<HTMLButtonElement>("#groundChips button")
      .forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.g === challenge.ground)));
    $("dirChips").hidden = challenge.ground !== "stairs" && challenge.ground !== "slope";
    document
      .querySelectorAll<HTMLButtonElement>("#dirChips button")
      .forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.d === challenge.direction)));
    for (const { row, input, out, def } of sliderEls.values()) {
      const [lo, hi] = rangeOf(def.key);
      input.min = String(lo);
      input.max = String(hi);
      input.step = String(def.step);
      input.value = String(challenge[def.key]);
      out.textContent = Number(challenge[def.key]).toFixed(def.digits) + def.unit;
      input.title = `${unclamped ? "Unclamped" : "Trained"} range: ${lo} to ${hi}`;
      paintRange(input);
      row.hidden = !def.grounds.includes(challenge.ground);
    }
    syncSpeed();
    $<HTMLInputElement>("unclamped").checked = unclamped;
    $<HTMLInputElement>("seed").value = String(challenge.seed);
    $("seedRow").hidden = challenge.ground !== "rough" && challenge.ground !== "mountain";
    $<HTMLInputElement>("note").value = challenge.note;
    $<HTMLTextAreaElement>("json").value = JSON.stringify(challenge);
    const match = Object.keys(PRESETS).find((n) => sameGround(PRESETS[n], challenge));
    presetSel.value = match ?? "__custom";
    const changesEl = $("changes");
    changesEl.className = changes.length ? "note warn" : "note";
    changesEl.textContent = changes.length
      ? (unclamped ? "Unclamped: " : "Scaled & clamped: ") + changes.join("; ")
      : unclamped
        ? "Clamp off — testing past trained range."
        : "";
  }

  async function applyFields() {
    if (deps.getActiveCourse()) return;
    lastAiAnswer = null;
    const next: Record<string, unknown> = { ...deps.getChallenge() };
    for (const { input, def } of sliderEls.values()) next[def.key] = Number(input.value);
    next.seed = Number($<HTMLInputElement>("seed").value);
    next.note = $<HTMLInputElement>("note").value;
    await deps.loadChallenge(next);
  }

  presetSel.onchange = () => {
    lastAiAnswer = null;
    if (presetSel.value !== "__custom") void deps.loadChallenge(PRESETS[presetSel.value]);
  };
  document.querySelectorAll<HTMLButtonElement>("#groundChips button").forEach((b) => {
    b.onclick = () => {
      lastAiAnswer = null;
      const c = deps.getChallenge();
      if (b.dataset.g === c.ground) return;
      void deps.loadChallenge({ ...c, ground: b.dataset.g, note: "" });
    };
  });
  document.querySelectorAll<HTMLButtonElement>("#dirChips button").forEach((b) => {
    b.onclick = () => {
      lastAiAnswer = null;
      void deps.loadChallenge({ ...deps.getChallenge(), direction: b.dataset.d, note: "" });
    };
  });
  $<HTMLInputElement>("unclamped").onchange = () => {
    const unclamped = $<HTMLInputElement>("unclamped").checked;
    deps.setUnclamped(unclamped);
    if (lastAiAnswer) {
      const res = challengeFromAnswer(lastAiAnswer, { unclamped });
      if (res.ok) {
        void deps.loadChallenge(res.challenge, res.changes);
        const aiClamp = $("aiClamp");
        aiClamp.className = res.changes.length ? "note warn" : "note";
        aiClamp.textContent = res.changes.length ? res.changes.join(" · ") : "";
        return;
      }
    }
    void deps.loadChallenge(deps.getChallenge());
  };
  $<HTMLInputElement>("seed").onchange = () => void applyFields();
  $<HTMLInputElement>("note").onchange = () => void applyFields();
  $("newSeed").onclick = () => {
    $<HTMLInputElement>("seed").value = String(Math.floor(Math.random() * 100000));
    void applyFields();
  };

  // AI scenario builder
  const aiStatus = $("aiStatus");
  const aiClamp = $("aiClamp");
  const aiPhoto = $<HTMLInputElement>("aiPhoto");
  function setPhotoPreview(file: File | null) {
    if (photoPreviewUrl) {
      URL.revokeObjectURL(photoPreviewUrl);
      photoPreviewUrl = null;
    }
    $("aiPhotoLbl").textContent = file ? "Photo ready" : "Add photo";
    $("aiPhotoWrap").hidden = !file;
    if (file) {
      photoPreviewUrl = URL.createObjectURL(file);
      $<HTMLImageElement>("aiPhotoImg").src = photoPreviewUrl;
    }
  }
  aiPhoto.onchange = () => setPhotoPreview(aiPhoto.files?.[0] ?? null);
  $("aiPhotoClear").onclick = () => {
    aiPhoto.value = "";
    setPhotoPreview(null);
  };
  function setAiStage(stageLabel: string, spin = true) {
    aiStatus.className = "note";
    if (spin) aiStatus.innerHTML = `<span class="ai-spin" aria-hidden="true"></span>${stageLabel}`;
    else aiStatus.textContent = stageLabel;
  }
  $("aiAsk").onclick = async () => {
    const button = $<HTMLButtonElement>("aiAsk");
    button.disabled = true;
    aiClamp.textContent = "";
    setAiStage("Reading prompt \u2192 Scaling \u2192 Building");
    try {
      const answer = await askAi($<HTMLTextAreaElement>("aiText").value, aiPhoto.files?.[0] ?? null);
      setAiStage("Scaling to robot \u2192 Building");
      const result = challengeFromAnswer(answer, { unclamped: deps.getUnclamped() });
      if (!result.ok) throw new AiError(result.reason);
      lastAiAnswer = answer;
      setAiStage("Building 3D terrain...");
      await deps.loadChallenge(result.challenge, result.changes);
      aiStatus.textContent = "Scenario built. Check the sliders, then press Run policy.";
      aiClamp.className = result.changes.length ? "note warn" : "note";
      aiClamp.textContent = result.changes.length ? result.changes.join(" \u00b7 ") : "";
    } catch (e) {
      aiStatus.className = "note err";
      aiStatus.textContent =
        (e instanceof AiError ? e.message : "Something went wrong.") +
        " You can pick a ready-made scenario below instead.";
      presetSel.focus();
    } finally {
      button.disabled = false;
    }
  };

  $("loadJson").onclick = () => {
    lastAiAnswer = null;
    try {
      void deps.loadChallenge(JSON.parse($<HTMLTextAreaElement>("json").value));
    } catch {
      $("changes").className = "note err";
      $("changes").textContent = "That is not valid JSON.";
    }
  };
  $("copyJson").onclick = () => void navigator.clipboard?.writeText($<HTMLTextAreaElement>("json").value);
  // One link for everything on screen: the course if one is loaded (otherwise the challenge),
  // plus the policy that is selected. Both "Share link" buttons use it.
  const shareUrl = () =>
    `${location.origin}${location.pathname}${queryFor({
      course: deps.getActiveCourse(),
      challenge: deps.getChallenge(),
      unclamped: deps.getUnclamped(),
      policy: deps.getPolicyId(),
    })}`;
  let flashTimer = 0;
  const copyShareLink = async (btn: HTMLButtonElement) => {
    const url = shareUrl();
    const what = deps.getActiveCourse() ? "course" : "challenge";
    const ok = await copyText(url);
    const long = url.length > MAX_SHARE_URL ? ` It is ${url.length} characters long, so some apps may cut it off.` : "";
    $("shareNote").textContent = ok
      ? `Link to this ${what} and policy copied.${long}`
      : `Your browser blocked copying. Copy this link by hand: ${url}`;
    const label = btn.dataset.label ?? btn.textContent ?? "";
    btn.dataset.label = label;
    btn.textContent = ok ? "Link copied" : "Copy failed";
    window.clearTimeout(flashTimer);
    flashTimer = window.setTimeout(() => (btn.textContent = label), 1800);
  };
  $("shareLink").onclick = () => void copyShareLink($<HTMLButtonElement>("shareLink"));
  $("copyLink").onclick = () => void copyShareLink($<HTMLButtonElement>("copyLink"));

  $<HTMLInputElement>("showScan").onchange = () => deps.setShowScan($<HTMLInputElement>("showScan").checked);
  $<HTMLInputElement>("stopOnFail").onchange = (e) =>
    deps.setStopOnFail((e.target as HTMLInputElement).checked);

  const bindSimSlider = (id: string, outId: string, fmt: (v: number) => string, apply: (v: number) => void) => {
    const el = $<HTMLInputElement>(id);
    paintRange(el);
    el.oninput = () => {
      const v = Number(el.value);
      $(outId).textContent = fmt(v);
      paintRange(el);
      apply(v);
    };
  };
  bindSimSlider("simMass", "simMassV", (v) => `${v.toFixed(2)}\u00d7`, (v) => {
    massScale = v;
    deps.setSimParams(massScale, motorScale);
  });
  bindSimSlider("simMotor", "simMotorV", (v) => `${v.toFixed(2)}\u00d7`, (v) => {
    motorScale = v;
    deps.setSimParams(massScale, motorScale);
  });
  bindSimSlider("simDelay", "simDelayV", (v) => `${v} ms`, (v) => {
    deps.setSensorDelaySteps(Math.round(v / 20));
  });
  const sensorSel = document.getElementById("simSensors") as HTMLSelectElement | null;
  if (sensorSel) {
    sensorSel.onchange = () => {
      const preset = sensorSel.value as SensorPreset;
      deps.setSensorPreset(preset);
      const noteEl = document.getElementById("simSensorNote");
      if (noteEl) {
        noteEl.textContent =
          preset === "ideal"
            ? ""
            : preset === "noisy_sensors"
              ? "Adds IMU, encoder, depth noise, and motor lag."
              : "Drops oracle velocity & behind-torso rays; uses stance-foot kinematics + forward depth map.";
      }
    };
  }

  $("ghostBtn").onclick = () => deps.toggleGhost();
  document.querySelectorAll<HTMLButtonElement>("#rateGrp button").forEach((b) => (b.onclick = () => deps.setRate(Number(b.dataset.r))));
  document.querySelectorAll<HTMLButtonElement>("#viewGrp button").forEach((b) => (b.onclick = () => deps.stage.setView(b.dataset.v as ViewName)));
  for (const [id, d] of [["zoomIn", -1], ["zoomOut", 1]] as const) {
    let t: number;
    const b = $(id);
    b.onpointerdown = (e) => {
      e.preventDefault();
      deps.stage.zoom(d);
      t = window.setInterval(() => deps.stage.zoom(d), 70);
    };
    ["pointerup", "pointerleave", "pointercancel"].forEach((ev) => b.addEventListener(ev, () => clearInterval(t)));
  }

  // Voice commands (Web Speech API if available)
  const SpeechRec =
    (window as unknown as { SpeechRecognition?: new () => unknown; webkitSpeechRecognition?: new () => unknown }).SpeechRecognition ||
    (window as unknown as { webkitSpeechRecognition?: new () => unknown }).webkitSpeechRecognition;
  if (SpeechRec) {
    const voiceBtn = $<HTMLButtonElement>("voiceBtn");
    voiceBtn.hidden = false;
    let rec: { continuous: boolean; interimResults: boolean; lang: string; onresult: (e: unknown) => void; onend: () => void; start: () => void; stop: () => void } | null = null;
    let listening = false;
    voiceBtn.onclick = () => {
      if (listening && rec) {
        rec.stop();
        return;
      }
      rec = new SpeechRec() as typeof rec;
      if (!rec) return;
      rec.continuous = true;
      rec.interimResults = false;
      rec.lang = "en-US";
      listening = true;
      voiceBtn.textContent = "Listening...";
      $("voiceStatus").textContent = 'Say "faster", "slower", "left", "right", "straight", "shove", "run", or "stop".';
      rec.onresult = (ev: unknown) => {
        const e = ev as { results: ArrayLike<ArrayLike<{ transcript: string }>> };
        const phrase = e.results[e.results.length - 1][0].transcript.toLowerCase().trim();
        $("voiceStatus").textContent = `Heard: "${phrase}"`;
        const c = deps.getChallenge();
        if (phrase.includes("faster")) {
          c.speed_mps = Math.min(Number(speedInput.max), Number((c.speed_mps + 0.2).toFixed(1)));
          speedInput.dispatchEvent(new Event("input"));
        } else if (phrase.includes("slower")) {
          c.speed_mps = Math.max(0, Number((c.speed_mps - 0.2).toFixed(1)));
          speedInput.dispatchEvent(new Event("input"));
        } else if (phrase.includes("left") || phrase.includes("right") || phrase.includes("straight")) {
          const nextTurn = phrase.includes("left") ? 0.4 : phrase.includes("right") ? -0.4 : 0;
          deps.setTurnRate(nextTurn);
          syncTurn();
          const runner = deps.getRunner();
          if (runner) runner.command[2] = nextTurn;
        } else if (phrase.includes("shove") || phrase.includes("push")) {
          $("shove").click();
        } else if (phrase.includes("reset")) {
          $("reset").click();
        } else if (phrase.includes("stop") || phrase.includes("pause")) {
          if (deps.isRunning()) $("run").click();
        } else if (phrase.includes("run") || phrase.includes("walk") || phrase.includes("go")) {
          if (!deps.isRunning()) $("run").click();
        }
      };
      rec.onend = () => {
        listening = false;
        voiceBtn.textContent = "Voice";
      };
      rec.start();
    };
  }

  addEventListener("keydown", (e) => {
    if (deps.isRoomActive()) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = document.activeElement?.tagName ?? "";
    const k = e.key.toLowerCase();
    if (tag === "TEXTAREA" || tag === "SELECT") return;
    if (tag === "INPUT" && (document.activeElement as HTMLInputElement).type !== "range") return;
    if (tag === "BUTTON" && (k === " " || k === "enter")) return;
    if (k === " ") {
      e.preventDefault();
      $("run").click();
    } else if (k === "r") $("reset").click();
    else if (k === "s") $("shove").click();
    else if (k === "arrowleft" || k === "arrowright") {
      e.preventDefault();
      const delta = k === "arrowleft" ? 0.1 : -0.1;
      const next = Math.max(-0.5, Math.min(0.5, Number((deps.getTurnRate() + delta).toFixed(1))));
      deps.setTurnRate(next);
      syncTurn();
      const runner = deps.getRunner();
      if (runner) runner.command[2] = next;
    } else if (k === "arrowup" || k === "arrowdown") {
      e.preventDefault();
      const c = deps.getChallenge();
      const delta = k === "arrowup" ? 0.1 : -0.1;
      c.speed_mps = Math.max(0, Math.min(Number(speedInput.max), Number((c.speed_mps + delta).toFixed(1))));
      speedInput.dispatchEvent(new Event("input"));
    } else if (k === "+" || k === "=") deps.stage.zoom(-1);
    else if (k === "-") deps.stage.zoom(1);
    else if (/^[1-5]$/.test(k)) deps.stage.setView(VIEW_NAMES[Number(k) - 1]);
  });

  function setCourseModeUi(on: boolean) {
    presetSel.disabled = on;
    $<HTMLTextAreaElement>("aiText").disabled = on;
    aiPhoto.disabled = on;
    $<HTMLButtonElement>("aiAsk").disabled = on;
    $<HTMLButtonElement>("aiPhotoClear").disabled = on;
    document
      .querySelectorAll<HTMLButtonElement>("#groundChips button, #dirChips button")
      .forEach((b) => (b.disabled = on));
    for (const { input } of sliderEls.values()) input.disabled = on;
    $<HTMLInputElement>("unclamped").disabled = on;
    $<HTMLInputElement>("seed").disabled = on;
    $<HTMLButtonElement>("newSeed").disabled = on;
    $<HTMLInputElement>("note").disabled = on;
    $<HTMLButtonElement>("loadJson").disabled = on;
  }

  return { showChallenge, syncSpeed, setCourseModeUi, presetSel };
}
