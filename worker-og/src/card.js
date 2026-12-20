// The 1200 x 630 card, as a satori element tree. satori turns it into SVG with text as paths,
// so no text from a link is ever parsed as markup. Colours are the riglab tokens
// (web/src/styles/tokens.css): paper, ink, oxide, draft green.
import { fitProfile, profilePoints } from "./profile.js";

export const CARD_W = 1200;
export const CARD_H = 630;
const C = { paper: "#eef0f1", lift: "#f8f9f9", ink: "#0d1013", steel: "#5d6874", rule: "#c9cfd3", oxide: "#f2600c", ok: "#14804a", scan: "#2f6fe4" };

const el = (type, style, children) => ({ type, props: { style, children } });
const text = (str, style) => el("div", { display: "flex", ...style }, str);

function terrainSvg(m) {
  const box = { w: 520, h: 360, pad: 24 };
  const { line, fill, robot } = fitProfile(profilePoints(m.pieces, m.seed), box);
  const { x, base, height, width, head } = robot;
  const torsoTop = base - height + head * 2;
  return {
    type: "svg",
    props: {
      width: box.w,
      height: box.h,
      viewBox: `0 0 ${box.w} ${box.h}`,
      xmlns: "http://www.w3.org/2000/svg",
      children: [
        { type: "path", props: { d: fill, fill: "#d8dde2" } },
        { type: "path", props: { d: line, fill: "none", stroke: C.ink, "stroke-width": 3, "stroke-linejoin": "round" } },
        // robot: torso, legs and a head, drawn to scale (1.2 m tall) beside the terrain
        { type: "rect", props: { x: x - width / 2, y: torsoTop, width, height: height * 0.42, rx: 5, fill: C.ink } },
        { type: "rect", props: { x: x - width / 2 + 3, y: torsoTop + height * 0.42, width: width * 0.36, height: base - torsoTop - height * 0.42, fill: C.ink } },
        { type: "rect", props: { x: x + width / 2 - 3 - width * 0.36, y: torsoTop + height * 0.42, width: width * 0.36, height: base - torsoTop - height * 0.42, fill: C.ink } },
        { type: "circle", props: { cx: x, cy: base - height + head, r: head, fill: C.oxide } },
      ],
    },
  };
}

export function cardTree(m) {
  const chip = ([k, v]) =>
    el("div", { display: "flex", alignItems: "baseline", paddingTop: 8, paddingBottom: 8, paddingLeft: 16, paddingRight: 16, border: `2px solid ${C.rule}`, borderRadius: 10, background: C.lift, marginRight: 12 }, [
      text(k, { fontSize: 22, color: C.steel, marginRight: 10 }),
      text(v, { fontSize: 28, fontWeight: 700 }),
    ]);
  const who = m.policyB ? `${m.policy ?? "default"} vs ${m.policyB}` : (m.policy ?? "default policy");
  const badge = m.pushed ? "Pushed past training" : "Within trained range";

  return el("div", { display: "flex", flexDirection: "column", width: CARD_W, height: CARD_H, background: C.paper, color: C.ink, fontFamily: "Inter", boxSizing: "border-box", paddingTop: 52, paddingRight: 64, paddingBottom: 44, paddingLeft: 64 }, [
    el("div", { display: "flex", alignItems: "center" }, [
      el("div", { display: "flex", width: 22, height: 22, borderRadius: 11, background: C.oxide, marginRight: 14 }, ""),
      text("riglab", { fontSize: 34, fontWeight: 700 }),
      text(m.routeLabel, { fontSize: 24, color: C.steel, marginLeft: 18 }),
    ]),
    el("div", { display: "flex", flex: 1, alignItems: "center" }, [
      el("div", { display: "flex", flexDirection: "column", width: 560, paddingRight: 28 }, [
        text(m.heading, { fontSize: m.heading.length > 16 ? 56 : 76, fontWeight: 700, lineHeight: 1.05, letterSpacing: -1 }),
        text(m.sub, { fontSize: 32, color: C.steel, marginTop: 14, lineHeight: 1.25 }),
        el("div", { display: "flex", flexWrap: "wrap", marginTop: 30 }, m.chips.map(chip)),
        el("div", { display: "flex", alignItems: "center", marginTop: 22 }, [
          text(who, { fontSize: 24, fontWeight: 700, marginRight: 16 }),
          text(badge, { fontSize: 22, color: m.pushed ? C.oxide : C.ok, fontWeight: 700 }),
        ]),
      ]),
      el("div", { display: "flex", width: 520, height: 360 }, [terrainSvg(m)]),
    ]),
    el("div", { display: "flex", justifyContent: "space-between", fontSize: 24, color: C.steel, borderTop: `2px solid ${C.rule}`, paddingTop: 18 }, [
      text("A humanoid RL policy, MuJoCo and ONNX, all in your browser", {}),
      text("Open the link and watch it try", { fontWeight: 700, color: C.ink }),
    ]),
  ]);
}

/** satori (already initialised) renders the tree to an SVG string. */
export async function renderCardSvg(satori, fonts, model) {
  return satori(cardTree(model), { width: CARD_W, height: CARD_H, fonts });
}
