// Scenario sliders, AI prompt/photo, JSON/share, disturbance controls, and camera/keyboard bindings for Compare mode.
import {
  EXTREME_LIMITS,
  LIMITS,
  PRESETS,
  challengeToQuery,
  type Challenge,
  type Ground,
} from "./challenge.ts";
import { copyText } from "./shareLink.ts";
import { AiError, askAi } from "./askAi.ts";
import { challengeFromAnswer, type AiAnswer } from "./aiChallenge.ts";
import { VIEW_NAMES, type ViewName } from "./compareStage.ts";
import { $, type Lane } from "./compareLane.ts";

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
  const lo = Number(input.min),
    hi = Number(input.max);
  input.style.setProperty(
    "--p",
    `${hi > lo ? ((Number(input.value) - lo) / (hi - lo)) * 100 : 0}%`,
  );
};

export type CompareControlsDeps = {
  lanes: Lane[];
  getChallenge: () => Challenge;
  getUnclamped: () => boolean;
  setUnclamped: (v: boolean) => void;
  getSpeed: () => number;
  setSpeed: (v: number) => void;
  getShoveN: () => number;
  setShoveN: (v: number) => void;
  setAutoEvery: (v: number) => void;
  getShowScan: () => boolean;
  setShowScan: (v: boolean) => void;
  getLinked: () => boolean;
  setLinked: (v: boolean) => void;
  setRate: (r: number) => void;
  setChallenge: (input: unknown, extra?: string[]) => Promise<void>;
  onRunClick: () => void;
  onResetClick: () => void;
  onShoveClick: () => void;
};

export function initCompareControls(deps: CompareControlsDeps) {
  let lastAiAnswer: Partial<AiAnswer> | null = null;
  let photoUrl: string | null = null;

  const rangeOf = (key: keyof Challenge): readonly [number, number] => {
    const src = deps.getUnclamped() ? EXTREME_LIMITS : LIMITS;
    return key === "slope_deg" && deps.getChallenge().ground === "mountain"
      ? src.mountain_slope_deg
      : (src as Record<string, readonly [number, number]>)[key];
  };

  const fieldEls = new Map<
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
    fieldEls.set(def.key, { row, input, out, def });
    input.oninput = () => {
      out.textContent = Number(input.value).toFixed(def.digits) + def.unit;
      paintRange(input);
    };
    input.onchange = () => void applyFields();
  }

  const presetSel = $<HTMLSelectElement>("preset");
  Object.keys(PRESETS).forEach((n) => presetSel.add(new Option(n, n)));
  presetSel.add(new Option("Custom", "__custom"));
  const sameGround = (a: Challenge, b: Challenge) =>
    (Object.keys(a) as (keyof Challenge)[]).every(
      (k) => k === "speed_mps" || k === "note" || a[k] === b[k],
    );

  const speedEl = $<HTMLInputElement>("speed");
  function syncSpeed() {
    const [, hi] = deps.getUnclamped() ? EXTREME_LIMITS.speed_mps : LIMITS.speed_mps;
    speedEl.min = String(LIMITS.speed_mps[0]);
    speedEl.max = String(hi);
    speedEl.value = String(deps.getSpeed());
    $("speedV").textContent = deps.getSpeed().toFixed(1) + " m/s";
    paintRange(speedEl);
  }

  function showChallenge(changes: string[] = []) {
    const challenge = deps.getChallenge();
    const unclamped = deps.getUnclamped();
    document
      .querySelectorAll<HTMLButtonElement>("#groundChips button")
      .forEach((b) =>
        b.setAttribute("aria-pressed", String(b.dataset.g === challenge.ground)),
      );
    $("dirChips").hidden =
      challenge.ground !== "stairs" && challenge.ground !== "slope";
    document
      .querySelectorAll<HTMLButtonElement>("#dirChips button")
      .forEach((b) =>
        b.setAttribute("aria-pressed", String(b.dataset.d === challenge.direction)),
      );
    for (const { row, input, out, def } of fieldEls.values()) {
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
    $("seedRow").hidden =
      challenge.ground !== "rough" && challenge.ground !== "mountain";
    $<HTMLTextAreaElement>("json").value = JSON.stringify(challenge);
    const match = Object.keys(PRESETS).find((n) =>
      sameGround(PRESETS[n], challenge),
    );
    presetSel.value = match ?? "__custom";
    const note = $("changes");
    note.className = changes.length ? "note warn" : "note";
    note.textContent = changes.length
      ? (unclamped ? "Unclamped: " : "Scaled & clamped: ") + changes.join("; ")
      : unclamped
        ? "Clamp off — testing past trained range."
        : "";
  }

  async function applyFields() {
    lastAiAnswer = null;
    const next: Record<string, unknown> = {
      ...deps.getChallenge(),
      speed_mps: deps.getSpeed(),
    };
    for (const { input, def } of fieldEls.values())
      next[def.key] = Number(input.value);
    next.seed = Number($<HTMLInputElement>("seed").value);
    next.note = "";
    await deps.setChallenge(next);
  }

  presetSel.onchange = () => {
    lastAiAnswer = null;
    if (presetSel.value !== "__custom")
      void deps.setChallenge(PRESETS[presetSel.value]);
  };
  document.querySelectorAll<HTMLButtonElement>("#groundChips button").forEach((b) => {
    b.onclick = () => {
      lastAiAnswer = null;
      const c = deps.getChallenge();
      if (b.dataset.g === c.ground) return;
      void deps.setChallenge({ ...c, ground: b.dataset.g, speed_mps: deps.getSpeed(), note: "" });
    };
  });
  document.querySelectorAll<HTMLButtonElement>("#dirChips button").forEach((b) => {
    b.onclick = () => {
      lastAiAnswer = null;
      void deps.setChallenge({
        ...deps.getChallenge(),
        direction: b.dataset.d,
        speed_mps: deps.getSpeed(),
        note: "",
      });
    };
  });
  $<HTMLInputElement>("unclamped").onchange = () => {
    const unclamped = $<HTMLInputElement>("unclamped").checked;
    deps.setUnclamped(unclamped);
    if (lastAiAnswer) {
      const res = challengeFromAnswer(lastAiAnswer, { unclamped });
      if (res.ok) {
        $("aiClamp").className = res.changes.length ? "note warn" : "note";
        $("aiClamp").textContent = res.changes.length ? res.changes.join(" \u00b7 ") : "";
        void deps.setChallenge(res.challenge, res.changes);
        return;
      }
    }
    void deps.setChallenge(deps.getChallenge());
  };
  $<HTMLInputElement>("seed").onchange = () => void applyFields();
  $("newSeed").onclick = () => {
    $<HTMLInputElement>("seed").value = String(Math.floor(Math.random() * 100000));
    void applyFields();
  };

  speedEl.oninput = () => {
    const s = Number(speedEl.value);
    deps.setSpeed(s);
    deps.getChallenge().speed_mps = s;
    syncSpeed();
    deps.lanes.forEach((l) => l.runner && (l.runner.command[0] = s));
    $<HTMLTextAreaElement>("json").value = JSON.stringify(deps.getChallenge());
  };

  const forceEl = $<HTMLInputElement>("force");
  paintRange(forceEl);
  forceEl.oninput = () => {
    const shoveN = Number(forceEl.value);
    deps.setShoveN(shoveN);
    $("forceV").textContent = shoveN + " N";
    paintRange(forceEl);
  };
  document.querySelectorAll<HTMLButtonElement>("#autoChips button").forEach((b) => {
    b.onclick = () => {
      deps.setAutoEvery(Number(b.dataset.s));
      document
        .querySelectorAll("#autoChips button")
        .forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    };
  });

  const aiPhoto = $<HTMLInputElement>("aiPhoto");
  function setPhotoPreview(file: File | null) {
    if (photoUrl) {
      URL.revokeObjectURL(photoUrl);
      photoUrl = null;
    }
    $("aiPhotoLbl").textContent = file ? "Photo ready" : "Add photo";
    $("aiPhotoWrap").hidden = !file;
    if (file) {
      photoUrl = URL.createObjectURL(file);
      $<HTMLImageElement>("aiPhotoImg").src = photoUrl;
    }
  }
  aiPhoto.onchange = () => setPhotoPreview(aiPhoto.files?.[0] ?? null);
  $("aiPhotoClear").onclick = () => {
    aiPhoto.value = "";
    setPhotoPreview(null);
  };
  $("aiAsk").onclick = async () => {
    const button = $<HTMLButtonElement>("aiAsk");
    const status = $("aiStatus");
    const aiClamp = $("aiClamp");
    button.disabled = true;
    aiClamp.textContent = "";
    status.className = "note";
    status.innerHTML = `<span class="ai-spin" aria-hidden="true"></span>Reading prompt \u2192 Scaling \u2192 Building`;
    try {
      const answer = await askAi(
        $<HTMLTextAreaElement>("aiText").value,
        aiPhoto.files?.[0] ?? null,
      );
      status.innerHTML = `<span class="ai-spin" aria-hidden="true"></span>Scaling to robot \u2192 Building`;
      const result = challengeFromAnswer(answer, { unclamped: deps.getUnclamped() });
      if (!result.ok) throw new AiError(result.reason);
      lastAiAnswer = answer;
      status.innerHTML = `<span class="ai-spin" aria-hidden="true"></span>Building 3D terrain...`;
      await deps.setChallenge(result.challenge, result.changes);
      status.textContent = "Scenario built. Check it, then press Run both.";
      aiClamp.className = result.changes.length ? "note warn" : "note";
      aiClamp.textContent = result.changes.length ? result.changes.join(" \u00b7 ") : "";
    } catch (e) {
      status.className = "note err";
      status.textContent =
        (e instanceof AiError ? e.message : "Something went wrong.") +
        " You can pick a ready-made scenario instead.";
      presetSel.focus();
    } finally {
      button.disabled = false;
    }
  };
  $("loadJson").onclick = () => {
    lastAiAnswer = null;
    try {
      void deps.setChallenge(JSON.parse($<HTMLTextAreaElement>("json").value));
    } catch {
      $("changes").className = "note err";
      $("changes").textContent = "That is not valid JSON.";
    }
  };
  $("copyJson").onclick = () =>
    void navigator.clipboard?.writeText($<HTMLTextAreaElement>("json").value);
  $("shareLink").onclick = async () => {
    // Record the two selected policies too. An uploaded model stays on this device, so it is left out.
    const pick = (id: string) => {
      const v = $<HTMLSelectElement>(id).value;
      return v === "upload" ? "" : v;
    };
    const query = challengeToQuery(deps.getChallenge(), deps.getUnclamped(), {
      policies: [pick("selA"), pick("selB")],
    });
    const url = `${location.origin}${location.pathname}${query}`;
    const ok = await copyText(url);
    $("shareNote").textContent = ok
      ? "Share link copied. It includes the challenge and both selected policies."
      : `Your browser blocked copying. Copy this link by hand: ${url}`;
  };

  $("run").onclick = () => deps.onRunClick();
  $("reset").onclick = () => deps.onResetClick();
  $("shove").onclick = () => deps.onShoveClick();
  document
    .querySelectorAll<HTMLButtonElement>("#rateGrp button")
    .forEach((b) => (b.onclick = () => deps.setRate(Number(b.dataset.r))));

  function setView(v: ViewName) {
    document
      .querySelectorAll("#viewGrp button")
      .forEach((x) =>
        x.setAttribute("aria-pressed", String((x as HTMLElement).dataset.v === v)),
      );
    deps.lanes.forEach((l) => l.setView(v));
  }
  document
    .querySelectorAll<HTMLButtonElement>("#viewGrp button")
    .forEach((b) => (b.onclick = () => setView(b.dataset.v as ViewName)));
  $("link").onclick = () => deps.setLinked(!deps.getLinked());
  $<HTMLInputElement>("showScan").onchange = () => {
    deps.setShowScan($<HTMLInputElement>("showScan").checked);
    deps.lanes.forEach((l) => l.syncScan());
  };

  const zoom = (d: number) =>
    deps.lanes.forEach((l) =>
      l.renderer.domElement.dispatchEvent(
        new WheelEvent("wheel", { deltaY: d * 240, bubbles: true, cancelable: true }),
      ),
    );
  for (const [id, d] of [
    ["zoomIn", -1],
    ["zoomOut", 1],
  ] as const) {
    let t: number;
    const b = $(id);
    b.onpointerdown = (e) => {
      e.preventDefault();
      zoom(d);
      t = window.setInterval(() => zoom(d), 70);
    };
    ["pointerup", "pointerleave", "pointercancel"].forEach((ev) =>
      b.addEventListener(ev, () => clearInterval(t)),
    );
  }
  addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || $("results").hasAttribute("open"))
      return;
    const tag = document.activeElement?.tagName ?? "";
    const k = e.key.toLowerCase();
    if (tag === "TEXTAREA" || tag === "SELECT") return;
    if (tag === "INPUT" && (document.activeElement as HTMLInputElement).type !== "range")
      return;
    if (tag === "BUTTON" && (k === " " || k === "enter")) return;
    if (k === " ") {
      e.preventDefault();
      $("run").click();
    } else if (k === "r") $("reset").click();
    else if (k === "s") $("shove").click();
    else if (k === "l") deps.setLinked(!deps.getLinked());
    else if (k === "+" || k === "=") zoom(-1);
    else if (k === "-") zoom(1);
    else if (/^[1-5]$/.test(k)) setView(VIEW_NAMES[Number(k) - 1]);
  });

  return { showChallenge, setView };
}
