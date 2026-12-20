// From a share link's query string to the facts a card shows. Everything in a link is untrusted,
// so it goes through the same cleanChallenge / cleanCourse the app uses, and the card only shows
// what survived. No DOM, no network.
import { describeGround } from "../../web/src/announce.ts";
import { cleanChallenge } from "../../web/src/challenge.ts";
import { cleanCourse } from "../../web/src/course.ts";
import { buildQuery, parseShare } from "../../web/src/shareLink.ts";
import { piecesFromChallenge } from "./profile.js";

const PIECE_WORD = { flat: "flat", stairs: "stairs", slope: "slope", mountain: "mountain", rough: "rough" };
const ROUTE_TITLES = { challenge: "Simulator", compare: "Compare" };

/** Returns null when the link carries no challenge or course (or is damaged). */
export function cardModel(search, route = "challenge") {
  const s = parseShare(search);
  if (!s) return null;
  const compare = route === "compare";
  const policy = s.policy ?? s.policies?.[0];
  const policyB = compare ? s.policies?.[1] : undefined;

  if (s.kind === "course") {
    const { course } = cleanCourse(s.raw);
    const kinds = [...new Set(course.pieces.map((p) => PIECE_WORD[p.type]))];
    return {
      kind: "course",
      heading: course.name,
      sub: `Custom course, ${course.pieces.length} ${course.pieces.length === 1 ? "piece" : "pieces"}${kinds.length ? `: ${kinds.join(", ")}` : ""}`,
      chips: [
        ["Speed", `${course.speed_mps} m/s`],
        ["Grip", `${course.grip}`],
        ["Seed", `${course.seed}`],
      ],
      pieces: course.pieces,
      seed: course.seed,
      policy,
      policyB,
      route,
      routeLabel: ROUTE_TITLES[route] ?? "Simulator",
      pushed: false,
      // The cleaned course, re-encoded: what the redirect and og:url carry, never the raw input.
      query: buildQuery({ course, policy, policies: s.policies }),
    };
  }

  const { challenge } = cleanChallenge(s.raw, { unclamped: s.unclamped });
  return {
    kind: "challenge",
    heading: titleCase(challenge.ground === "flat" ? "flat ground" : challenge.ground),
    sub: describeGround(challenge),
    chips: [
      ["Speed", `${challenge.speed_mps} m/s`],
      ["Grip", `${challenge.grip}`],
      ["Seed", `${challenge.seed}`],
    ],
    pieces: piecesFromChallenge(challenge),
    seed: challenge.seed,
    policy,
    policyB,
    route,
    routeLabel: ROUTE_TITLES[route] ?? "Simulator",
    pushed: s.unclamped,
    query: buildQuery({ challenge, unclamped: s.unclamped, policy, policies: s.policies }),
  };
}

const titleCase = (t) => t.charAt(0).toUpperCase() + t.slice(1);

/** Plain-text title and description for og:title / og:description / twitter:*. */
export function cardText(m) {
  const who = m.policyB ? `${m.policy ?? "default"} vs ${m.policyB}` : m.policy ? `policy ${m.policy}` : "the default policy";
  const title = m.route === "compare" ? `Compare on ${m.sub}` : `Can a humanoid walk ${m.sub}?`;
  const chips = m.chips.map(([k, v]) => `${k} ${v}`).join(", ");
  const pushed = m.pushed ? " Pushed past the trained range." : "";
  return {
    title: truncate(title, 90),
    description: truncate(`riglab, ${m.routeLabel}: ${m.sub}. ${chips}. Running ${who}.${pushed} Open the link and watch it try.`, 200),
  };
}

const truncate = (s, n) => (s.length <= n ? s : `${s.slice(0, n - 1)}\u2026`);
