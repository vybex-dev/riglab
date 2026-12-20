// Landing route: lightweight editorial overview + 2D canvas hero scene.
// Intentionally imports NO three.js, onnxruntime-web, or @mujoco/mujoco.
import "./landing.css";
import { LOGO_SVG, type RouteDispose, type Shell } from "../shell.ts";

function landingHtml(shell: Shell): string {
  const challengeHref = shell.routeHref("challenge");
  const compareHref = shell.routeHref("compare");
  const agentHref = shell.routeHref("agent");
  const homeHref = shell.routeHref("landing");
  const navBrandSvg = LOGO_SVG.replace('width="56.9"', 'width="62.6"').replace('height="20"', 'height="22"');

  return `<div class="landing-root">
    <a class="skip" href="#modes">Skip to content</a>

    <nav class="nav" id="nav" aria-label="Main">
      <div class="w">
        <a class="brand" href="${homeHref}" data-route="landing" aria-label="riglab home">${navBrandSvg}</a>
        <div class="links">
          <a href="#modes">Modes</a><a href="#method">Method</a><a href="#results">Results</a><a href="#specs">Specs</a><a href="https://github.com/vybex-dev/riglab">Source</a>
        </div>
        <a class="btn p sm" href="${challengeHref}" data-route="challenge">Open the simulator</a>
        <button class="menu-btn" id="menuBtn" aria-expanded="false" aria-controls="menu">Menu</button>
      </div>
      <div class="menu" id="menu">
        <a href="#modes">Modes</a><a href="#method">Method</a><a href="#results">Results</a><a href="#specs">Specs</a><a href="https://github.com/vybex-dev/riglab">Source</a><a class="btn p" href="${challengeHref}" data-route="challenge">Open the simulator</a>
      </div>
    </nav>

    <header class="hero">
      <div class="scene">
        <canvas
          id="stage"
          role="img"
          aria-label="The robot walking over stairs, slopes and rough ground, with the ground scan its policy reads shown as blue lines"
        ></canvas>
        <div class="hud">
          <div class="w">
            <span>Ground <b id="lab">flat</b></span>
            <span><i class="sw"></i>The ground scan the policy reads: 105 height samples around the torso</span>
            <button type="button" id="pauseBtn" aria-pressed="false">Pause scene</button>
          </div>
        </div>
      </div>
      <div class="w hero-copy">
        <h1><span>Describe the ground.</span> <span>See if the robot can walk it.</span></h1>
        <p class="sub">
          riglab is a 1.2 m simulated humanoid, trained with reinforcement learning on stairs, slopes and rough ground.
          Type a sentence or upload a photo and it builds the terrain, all in your browser.
        </p>
        <div class="cta">
          <a class="btn p" href="${challengeHref}" data-route="challenge">Open the simulator</a><a class="btn o" href="https://github.com/vybex-dev/riglab">Read the source</a>
        </div>
      </div>
    </header>

    <main>
      <section id="modes">
        <div class="w">
          <div class="sec-head">
            <h2>Three ways to test the robot</h2>
            <p>
              All three use the same physics and the same fall rules, so a fall found by the agent can be imported into
              the simulator and replayed.
            </p>
          </div>

          <a class="mode" href="${challengeHref}" data-route="challenge">
            <svg viewBox="0 0 200 120" aria-hidden="true">
              <polygon fill="currentColor" points="0,100 50,100 50,88 76,88 76,76 102,76 102,64 200,64 200,120 0,120" />
              <g stroke="#2f6fe4" stroke-width="1" opacity=".7">
                <path d="M118 40V64M130 40V64M142 40V64M154 40V64M166 40V64M178 40V64M190 40V64" />
              </g>
              <path d="M150 42l-5 22M150 42l7 22" stroke="#3a424c" stroke-width="3.5" stroke-linecap="round" fill="none" />
              <rect x="138" y="63" width="14" height="3" fill="#f2600c" />
              <rect x="152" y="63" width="14" height="3" fill="#f2600c" />
              <rect x="141" y="20" width="18" height="22" fill="#2f6fe4" />
              <rect x="137.500" y="2" width="26" height="16" fill="#eef0f1" stroke="currentColor" stroke-width="1.5" />
              <path d="M62 31H122" stroke="#f2600c" stroke-width="2.5" />
              <path d="M122 26l12 5-12 5z" fill="#f2600c" />
            </svg>
            <div>
              <h3>Simulator</h3>
              <p>
                Build a challenge. Describe the ground, upload a photo or pick a preset, then watch one robot try it.
                Shove it, replay every fall and export the crash log.
              </p>
              <span class="go ul">Open the simulator</span>
            </div>
            <ul>
              <li>Sentence, photo or preset</li>
              <li>Manual shoves and speed</li>
              <li>Crash log with replay</li>
            </ul>
          </a>

          <a class="mode" href="${compareHref}" data-route="compare">
            <svg viewBox="0 0 200 120" aria-hidden="true">
              <g fill="none" stroke="currentColor" stroke-width="2">
                <path d="M0 50H50V44H76V38H102V32H200" />
                <path d="M0 102H50V96H76V90H102V84H200" />
              </g>
              <path d="M0 40H50V34H76V28H102V22H194" fill="none" stroke="#2f6fe4" stroke-width="2.5" />
              <circle cx="194" cy="22" r="4" fill="#2f6fe4" />
              <path d="M0 92H50V86H76V80H98" fill="none" stroke="#2f6fe4" stroke-width="2.5" />
              <path d="M92 74l12 12M104 74L92 86" stroke="#f2600c" stroke-width="3" />
              <path d="M104 80H190" stroke="#aab3bb" stroke-width="1.5" stroke-dasharray="3 4" />
            </svg>
            <div>
              <h3>Compare</h3>
              <p>
                Two models, same ground. Put two policies side by side on identical terrain, speed and shoves, and see
                which one stays up longer. Load your own .onnx file for either lane.
              </p>
              <span class="go ul">Compare two models</span>
            </div>
            <ul>
              <li>Live distance and upright charts</li>
              <li>Benchmark of every ready-made scenario</li>
              <li>Linked cameras, five views</li>
            </ul>
          </a>

          <a class="mode" href="${agentHref}" data-route="agent">
            <svg viewBox="0 0 200 120" aria-hidden="true" data-grid></svg>
            <div>
              <h3>Auto agent</h3>
              <p>
                Test a model on everything. Upload a policy and an agent runs it on every ground, grip, shove and speed
                change the simulator defines, then finds the hardest value it still passes.
              </p>
              <span class="go ul">Run the agent</span>
            </div>
            <ul>
              <li>Quick, standard or full: about 30 to 670 runs</li>
              <li>Falls kept as crash logs</li>
              <li>One JSON file to train from</li>
            </ul>
          </a>
        </div>
      </section>

      <section id="method" class="lift">
        <div class="w">
          <div class="sec-head">
            <h2>From a sentence to a fall or a finish</h2>
          </div>
          <div class="steps">
            <div class="step">
              <span class="n">1</span>
              <h3>Describe it</h3>
              <p>
                Write a sentence or upload a photo. Photos are shrunk on your device and stripped of metadata before they
                leave it.
              </p>
              <div class="figure" aria-hidden="true">
                <div class="field"><i></i><span>six steep stairs going up</span></div>
                <div class="field-note">A sentence or a photo of real terrain.</div>
              </div>
            </div>
            <div class="step">
              <span class="n">2</span>
              <h3>Scale it</h3>
              <p>
                An AI fills a fixed form. Plain code shrinks a house step to robot size, clamps it to what the robot
                trained on, and lists every change.
              </p>
              <div class="figure" aria-hidden="true">
                <div class="clamp">
                  <div>
                    <span>Stair rise</span>
                    <span class="track"><i class="ok" style="left: 26%; width: 30%"></i><i class="to" style="left: 56%; width: 26%"></i><i class="ask" style="left: 82%"></i></span>
                  </div>
                  <div>
                    <span>Slope</span>
                    <span class="track"><i class="ok" style="left: 8%; width: 52%"></i><i class="to" style="left: 60%; width: 20%"></i><i class="ask" style="left: 80%"></i></span>
                  </div>
                  <div>
                    <span>Speed</span>
                    <span class="track"><i class="ok" style="left: 8%; width: 58%"></i><i class="to" style="left: 66%; width: 16%"></i><i class="ask" style="left: 82%"></i></span>
                  </div>
                </div>
                <div class="field-note">Black is what the robot trained on. A value outside it is pulled back to the edge.</div>
              </div>
            </div>
            <div class="step">
              <span class="n">3</span>
              <h3>Run it</h3>
              <p>
                MuJoCo physics and the policy run locally. Each fall is saved with its challenge, so you can replay it or
                export it.
              </p>
              <div class="figure" aria-hidden="true">
                <svg class="loop" viewBox="0 0 360 132">
                  <g fill="none" stroke="currentColor" stroke-width="1.5">
                    <rect x="1" y="14" width="96" height="48" fill="#fff" stroke="#c9cfd3" />
                    <rect x="132" y="14" width="96" height="48" fill="currentColor" />
                    <rect x="263" y="14" width="96" height="48" fill="#fff" stroke="#c9cfd3" />
                    <path d="M97 38H132M228 38H263" />
                    <path d="M311 62V104H49V66" stroke="#2f6fe4" />
                  </g>
                  <path d="M45 66l4-9 4 9zM128 34l8 4-8 4zM259 34l8 4-8 4z" fill="currentColor" />
                  <text x="49" y="42" text-anchor="middle">153 inputs</text>
                  <text x="180" y="42" text-anchor="middle" style="fill: #fff">Policy</text>
                  <text x="311" y="42" text-anchor="middle">12 targets</text>
                  <text class="sm" x="180" y="124" text-anchor="middle">every 20 ms, with physics stepping 4 times</text>
                </svg>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section id="results">
        <div class="w">
          <div class="sec-head">
            <h2>Scored on fixed tests with a fixed seed</h2>
            <p>Each square is one of 500 trials, passes first. Nothing was hidden or re-run.</p>
          </div>
          <div class="key" aria-hidden="true"><span><i></i>Passed</span><span><i class="f"></i>Did not pass</span></div>

          <div class="trial">
            <div>
              <h3>Flat walking</h3>
              <p class="rule">Pass rule: no fall.</p>
            </div>
            <div class="chart" data-pass="498" style="--d: 0s" aria-hidden="true"></div>
            <div class="score"><b>99.6%</b><span>498 of 500 passed</span></div>
          </div>
          <div class="trial">
            <div>
              <h3>Slopes to 15°</h3>
              <p class="rule">Pass rule: no fall, moves 2.5 m, reaches half the asked speed.</p>
            </div>
            <div class="chart" data-pass="490" style="--d: 0.12s" aria-hidden="true"></div>
            <div class="score"><b>98.0%</b><span>490 of 500 passed</span></div>
          </div>
          <div class="trial">
            <div>
              <h3>Stairs, 3 to 8 cm</h3>
              <p class="rule">Pass rule: no fall, moves 2.5 m, reaches half the asked speed.</p>
            </div>
            <div class="chart" data-pass="482" style="--d: 0.24s" aria-hidden="true"></div>
            <div class="score"><b>96.4%</b><span>482 of 500 passed</span></div>
          </div>
          <div class="trial">
            <div>
              <h3>Mountain, 1.2 m</h3>
              <p class="rule">Pass rule: no fall, reaches the summit in 20 s.</p>
            </div>
            <div class="chart" data-pass="399" style="--d: 0.36s" aria-hidden="true"></div>
            <div class="score"><b>79.8%</b><span>399 of 500 passed</span></div>
          </div>

          <p class="weak">
            <b>The mountain is the weak spot.</b>
            A longer training run did not improve it (best 385 of 500), and the result is published as is in the <a href="docs/failure-ledger">failure ledger</a>.
          </p>
        </div>
      </section>

      <section id="specs" class="lift">
        <div class="w specs">
          <svg class="elev" viewBox="0 0 320 360" role="img" aria-label="Side view of the robot with a dimension line showing a height of 1.2 metres">
            <path d="M0 330H320" stroke="currentColor" stroke-width="2" />
            <g stroke="currentColor" stroke-width="1.5" fill="none">
              <path d="M40 30V330M30 30H50M30 330H50" />
            </g>
            <text x="54" y="186">1.2 m</text>
            <path d="M178 226L164 278L158 322M202 226L216 276L228 322" stroke="#3a424c" stroke-width="13" stroke-linecap="round" stroke-linejoin="round" fill="none" />
            <rect x="124" y="322" width="70" height="8" fill="#f2600c" />
            <rect x="196" y="322" width="70" height="8" fill="#f2600c" />
            <rect x="144" y="118" width="92" height="104" rx="10" fill="#2f6fe4" />
            <rect x="180" y="104" width="20" height="14" fill="currentColor" />
            <rect x="134" y="30" width="112" height="76" rx="14" fill="#eef0f1" stroke="currentColor" stroke-width="3" />
            <rect x="194" y="56" width="44" height="18" rx="6" fill="currentColor" />
            <g fill="#eef0f1" stroke="currentColor" stroke-width="3">
              <circle cx="190" cy="226" r="11" />
              <circle cx="164" cy="278" r="8" />
              <circle cx="216" cy="276" r="8" />
            </g>
          </svg>
          <div>
            <h2 style="margin-bottom: clamp(28px, 4vw, 48px)">The robot, in numbers</h2>
            <div class="grp">
              <h3>Robot</h3>
              <dl>
                <dt>Height</dt>
                <dd>1.2 m</dd>
                <dt>Actuated joints</dt>
                <dd>12</dd>
              </dl>
            </div>
            <div class="grp">
              <h3>Policy</h3>
              <dl>
                <dt>Inputs</dt>
                <dd>153</dd>
                <dt>Format</dt>
                <dd>ONNX, about 1 MB</dd>
                <dt>Rate</dt>
                <dd>50 Hz</dd>
              </dl>
            </div>
            <div class="grp">
              <h3>Simulation</h3>
              <dl>
                <dt>Engine</dt>
                <dd>MuJoCo 3.11.0, WebAssembly</dd>
                <dt>Physics rate</dt>
                <dd>200 Hz</dd>
              </dl>
            </div>
            <div class="grp">
              <h3>Training</h3>
              <dl>
                <dt>Framework</dt>
                <dd>mjlab 1.6.1, PPO</dd>
              </dl>
            </div>
          </div>
        </div>
      </section>

      <section class="end on-dark">
        <div class="w">
          <h2>Try to make it fall.</h2>
          <div class="body">
            <p>
              Pick a preset or describe your own ground. Forward walking up to 1.0 m/s is what it trained for, and
              anything outside that range is clamped. This is a simulation only; nothing has run on hardware.
            </p>
            <div class="cta">
              <a class="btn p" href="${challengeHref}" data-route="challenge">Open the simulator</a><a class="btn o" href="https://github.com/vybex-dev/riglab">Read the source</a>
            </div>
          </div>
        </div>
      </section>
    </main>

    <footer>
      <div class="w">
        <div class="foot">
          <div>
            <a class="brand" href="${homeHref}" data-route="landing" aria-label="riglab home">${LOGO_SVG}</a>
            <p>A 1.2 m simulated humanoid that walks stairs, slopes and rough ground. Physics and policy run in your browser.</p>
          </div>
          <div>
            <h3>Test the robot</h3>
            <ul>
              <li><a href="${challengeHref}" data-route="challenge">Simulator</a></li>
              <li><a href="${compareHref}" data-route="compare">Compare</a></li>
              <li><a href="${agentHref}" data-route="agent">Auto agent</a></li>
            </ul>
          </div>
          <div>
            <h3>About</h3>
            <ul>
              <li><a href="#method">Method</a></li>
              <li><a href="#results">Results</a></li>
              <li><a href="#specs">Specs</a></li>
            </ul>
          </div>
          <div>
            <h3>Project</h3>
            <ul>
              <li><a href="https://github.com/vybex-dev/riglab">Source</a></li>
              <li><a href="https://github.com/vybex-dev/riglab/blob/main/LICENSE">Apache 2.0 license</a></li>
            </ul>
          </div>
        </div>
        <div class="legal">
          <span>Simulation only. Nothing has run on hardware.</span>
          <a class="powered-by-vybex" href="https://vybex-dev.vercel.app" target="_blank" rel="noopener"
            >Powered by <span class="pbv-wordmark">VYBEX</span></a
          >
        </div>
      </div>
    </footer>
  </div>`;
}

export function mount(root: HTMLElement, shell: Shell): RouteDispose {
  shell.setDocumentMeta(
    "riglab: Describe the ground, see if the robot can walk it",
    "A 1.2 m simulated humanoid trained with reinforcement learning on stairs, slopes and rough ground. Simulate, compare two models, or auto-test your own. Physics and policy run in your browser.",
  );
  root.innerHTML = landingHtml(shell);

  const ac = new AbortController();
  const { signal } = ac;
  const observers: IntersectionObserver[] = [];

  // Page chrome: menu, nav hairline, unit charts, small diagram
  const nav = document.getElementById("nav")!;
  const btn = document.getElementById("menuBtn")!;
  const menu = document.getElementById("menu")!;
  const onScroll = () => nav.classList.toggle("scrolled", scrollY > 8);
  onScroll();
  addEventListener("scroll", onScroll, { passive: true, signal });
  btn.addEventListener(
    "click",
    () => {
      const open = menu.classList.toggle("open");
      btn.setAttribute("aria-expanded", String(open));
      btn.textContent = open ? "Close" : "Menu";
    },
    { signal },
  );
  menu.addEventListener(
    "click",
    (e) => {
      if ((e.target as Element | null)?.closest("a")) {
        menu.classList.remove("open");
        btn.setAttribute("aria-expanded", "false");
        btn.textContent = "Menu";
      }
    },
    { signal },
  );

  // One square per trial: 500 squares, 50 across. Passes come first.
  const COLS = 50,
    ROWS = 10,
    Z = 5,
    G = 2;
  const W = COLS * (Z + G) - G,
    H = ROWS * (Z + G) - G;
  const charts = root.querySelectorAll<HTMLElement>(".chart[data-pass]");
  charts.forEach((el) => {
    const pass = Number(el.dataset.pass);
    let p = "",
      f = "";
    for (let i = 0; i < COLS * ROWS; i++) {
      const d = `M${(i % COLS) * (Z + G)} ${Math.floor(i / COLS) * (Z + G)}h${Z}v${Z}h-${Z}z`;
      if (i < pass) p += d;
      else f += d;
    }
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" focusable="false"><path class="p" d="${p}"/><path class="f" d="${f}"/></svg>`;
  });
  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver(
      (es) =>
        es.forEach((e) => {
          if (e.isIntersecting) {
            e.target.classList.add("in");
            io.unobserve(e.target);
          }
        }),
      { threshold: 0.4 },
    );
    charts.forEach((c) => io.observe(c));
    observers.push(io);
  } else {
    charts.forEach((c) => c.classList.add("in"));
  }

  // Auto agent diagram: a run of test cells. Done, failed, running, waiting.
  root.querySelectorAll<SVGElement>("[data-grid]").forEach((svg) => {
    const fails = new Set([7, 23, 31, 38]);
    let out = "";
    for (let i = 0; i < 84; i++) {
      const x = 4 + (i % 14) * 14,
        y = 18 + Math.floor(i / 14) * 14;
      if (i === 44) out += `<rect x="${x}" y="${y}" width="10" height="10" fill="none" stroke="#2f6fe4" stroke-width="2"/>`;
      else
        out += `<rect x="${x}" y="${y}" width="10" height="10" fill="${i > 44 ? "#c9cfd3" : fails.has(i) ? "#f2600c" : "currentColor"}"/>`;
    }
    svg.innerHTML = out;
  });

  // Hero scene: the same ground the robot trained on, scrolling past a walking robot
  const cv = document.getElementById("stage") as HTMLCanvasElement;
  const c = cv.getContext("2d")!;
  const lab = document.getElementById("lab")!;
  const pauseBtn = document.getElementById("pauseBtn") as HTMLButtonElement;
  const P = 2400,
    S = 40,
    L = 52,
    A = 27,
    V = 48;
  let Hu = 380,
    BASE = 312;
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const Hh = new Float32Array(P + 1);
  const Tn: string[] = [];
  let px = 0,
    h = 0;
  function seg(n: string, w: number, fn: (i: number) => number, keep = false) {
    const h0 = h;
    for (let i = 0; i < w; i++, px++) {
      Hh[px] = h0 + fn(i);
      Tn[px] = n;
    }
    if (!keep) h = h0 + fn(w - 1);
  }
  seg("flat", 300, () => 0);
  seg("stairs, going up", 288, (i) => 9 * (Math.floor(i / 48) + 1));
  seg("flat", 120, () => 0);
  seg("stairs, going down", 288, (i) => -9 * (Math.floor(i / 48) + 1));
  seg("flat", 160, () => 0);
  seg("slope, going up", 260, (i) => (i + 1) * 0.15);
  seg("flat", 80, () => 0);
  seg("slope, going down", 260, (i) => -(i + 1) * 0.15);
  seg("flat", 100, () => 0);
  seg("rough ground", 220, (i) => 4 * Math.sin(i * 0.19) * Math.sin(i * 0.053) + 2 * Math.sin(i * 0.41), true);
  while (px <= P) {
    Hh[px] = 0;
    Tn[px++] = "flat";
  }
  const g = (x: number) => {
    x = ((x % P) + P) % P;
    const i = Math.floor(x),
      f = x - i;
    return Hh[i] + (Hh[i + 1] - Hh[i]) * f;
  };
  const ridge = (x: number) => 22 + 16 * Math.sin(x * 0.0071) + 9 * Math.sin(x * 0.019 + 1.3) + 5 * Math.sin(x * 0.047);
  let X = 240,
    HY = L,
    last = 0,
    Wview = 0,
    u = 1,
    dpr = 1,
    run = true,
    userPaused = false,
    lastLab = "",
    rafId = 0,
    disposed = false;

  function size() {
    dpr = devicePixelRatio || 1;
    const r = cv.getBoundingClientRect();
    Wview = r.width;
    Hu = Wview > 900 ? 380 : 300;
    BASE = Hu - 68;
    u = r.height / Hu;
    cv.width = Math.round(r.width * dpr);
    cv.height = Math.round(r.height * dpr);
  }
  function foot(o: number) {
    const q = X / S + o,
      i = Math.floor(q),
      f = q - i,
      p = (i - o) * S + S / 4;
    if (f < 0.5) return { x: p, y: g(p), pl: 1 };
    const s = (f - 0.5) * 2,
      e = s * s * (3 - 2 * s),
      a = g(p),
      b = g(p + S);
    return { x: p + S * e, y: a + (b - a) * e + Math.sin(Math.PI * s) * (8 + Math.abs(b - a) * 1.3), pl: 0 };
  }
  function rr(x: number, y: number, w: number, hRect: number, r: number) {
    c.beginPath();
    if (c.roundRect) c.roundRect(x, y, w, hRect, r);
    else c.rect(x, y, w, hRect);
  }
  function joint(x: number, y: number, r: number) {
    c.fillStyle = "#eef0f1";
    c.strokeStyle = "#0d1013";
    c.lineWidth = 1.6;
    c.beginPath();
    c.arc(x, y, r, 0, 7);
    c.fill();
    c.stroke();
  }
  function leg(hx: number, hy: number, f: { x: number; y: number; pl: number }, col: string) {
    const fx = f.x,
      fy = BASE - f.y,
      dx = fx - hx,
      dy = fy - hy;
    const len = Math.hypot(dx, dy) || 1;
    const d = Math.min(len, 2 * A - 0.2),
      a = d / 2,
      k = Math.sqrt(Math.max(0, A * A - a * a));
    const ux = dx / len,
      uy = dy / len;
    let nx = -uy,
      ny = ux;
    if (nx < 0) {
      nx = -nx;
      ny = -ny;
    }
    const kx = hx + ux * a + nx * k,
      ky = hy + uy * a + ny * k;
    c.strokeStyle = col;
    c.lineWidth = 7;
    c.lineCap = "round";
    c.lineJoin = "round";
    c.beginPath();
    c.moveTo(hx, hy);
    c.lineTo(kx, ky);
    c.lineTo(fx, fy - 4);
    c.stroke();
    c.fillStyle = "#f2600c";
    c.fillRect(fx - 13, fy - 8, 35, 8);
    joint(kx, ky, 4);
  }
  function draw() {
    const frac = Wview > 900 ? 0.7 : 0.5;
    const Wu = Wview / u,
      cam = X - Wu * frac;
    c.setTransform(dpr * u, 0, 0, dpr * u, 0, 0);
    c.clearRect(0, 0, Wu, Hu);

    const rc = cam * 0.35;
    c.beginPath();
    c.moveTo(0, BASE);
    for (let sx = 0; sx <= Wu + 6; sx += 6) c.lineTo(sx, BASE - 14 - ridge(rc + sx));
    c.lineTo(Wu + 6, BASE);
    c.closePath();
    c.fillStyle = "#e2e6e8";
    c.fill();

    c.beginPath();
    c.moveTo(0, Hu);
    for (let sx = 0; sx <= Wu + 4; sx += 3) c.lineTo(sx, BASE - g(cam + sx));
    c.lineTo(Wu + 4, Hu);
    c.closePath();
    c.fillStyle = "#0d1013";
    c.fill();

    const fa = foot(0),
      fb = foot(0.5);
    const t = Math.max(fa.y, fb.y) * 0.5 + (fa.y + fb.y) / 4 + L * 0.97;
    HY += (t - HY) * 0.16;
    c.setTransform(dpr * u, 0, 0, dpr * u, -cam * dpr * u, 0);
    const hx = X,
      hy = BASE - HY,
      bob = Math.abs(Math.sin((Math.PI * X) / S)) * 1.5;

    c.strokeStyle = "rgba(47,111,228,.55)";
    c.fillStyle = "#2f6fe4";
    c.lineWidth = 1;
    for (let sx = -36; sx <= 130; sx += 11) {
      const wx = X + sx,
        gy = BASE - g(wx);
      c.beginPath();
      c.moveTo(wx, hy - 6);
      c.lineTo(wx, gy);
      c.stroke();
      c.beginPath();
      c.arc(wx, gy, 2, 0, 7);
      c.fill();
    }
    leg(hx, hy - bob, fb, "#8a939b");
    c.fillStyle = "#2f6fe4";
    rr(hx - 23, hy - bob - 54, 46, 52, 5);
    c.fill();
    c.fillStyle = "#0d1013";
    c.fillRect(hx - 5, hy - bob - 60, 10, 7);
    c.fillStyle = "#eef0f1";
    c.strokeStyle = "#0d1013";
    c.lineWidth = 2;
    rr(hx - 28, hy - bob - 98, 56, 38, 7);
    c.fill();
    c.stroke();
    c.fillStyle = "#0d1013";
    rr(hx + 3, hy - bob - 86, 22, 9, 3);
    c.fill();
    leg(hx, hy - bob, fa, "#3a424c");
    joint(hx, hy - bob, 5.5);
    [fa, fb].forEach((f) => {
      if (f.pl) {
        c.strokeStyle = "#f2600c";
        c.lineWidth = 1.5;
        c.beginPath();
        c.arc(f.x + 4, BASE - f.y, 7, 0, 7);
        c.stroke();
      }
    });
    const name = Tn[Math.floor(((X % P) + P) % P)];
    if (name !== lastLab) {
      lab.textContent = name;
      lastLab = name;
    }
  }
  function tick(ts: number) {
    if (disposed || !run) {
      last = 0;
      rafId = 0;
      return;
    }
    const dt = last ? Math.min(0.05, (ts - last) / 1000) : 0;
    last = ts;
    X += V * dt;
    draw();
    rafId = requestAnimationFrame(tick);
  }
  function go() {
    if (disposed || run) return;
    run = true;
    last = 0;
    rafId = requestAnimationFrame(tick);
  }
  size();
  addEventListener(
    "resize",
    () => {
      size();
      draw();
    },
    { signal },
  );
  if (still) {
    X = 318;
    draw();
    pauseBtn.hidden = true;
  } else {
    const heroIo = new IntersectionObserver((e) => {
      if (e[0].isIntersecting && !userPaused) go();
      else run = false;
    });
    heroIo.observe(cv);
    observers.push(heroIo);
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.hidden) run = false;
        else if (!userPaused) go();
      },
      { signal },
    );
    pauseBtn.addEventListener(
      "click",
      () => {
        userPaused = !userPaused;
        pauseBtn.setAttribute("aria-pressed", String(userPaused));
        pauseBtn.textContent = userPaused ? "Play scene" : "Pause scene";
        if (userPaused) run = false;
        else go();
      },
      { signal },
    );
    rafId = requestAnimationFrame(tick);
  }

  document.documentElement.dataset.ready = "1";

  return () => {
    disposed = true;
    run = false;
    if (rafId) cancelAnimationFrame(rafId);
    ac.abort();
    observers.forEach((io) => io.disconnect());
  };
}
