// Which of two models is better, and what the weaker one should change. Pure rules, no DOM.
export type Stats = { n: number; vx: number; h: number; h2: number; tilt: number };
export const emptyStats = (): Stats => ({ n: 0, vx: 0, h: 0, h2: 0, tilt: 0 });

export type Run = { scenario: string; shoved: boolean; fell: boolean; speed: number; stats: Stats };
export type Habits = { steps: string; terrain: string; pushes: string; smooth: string; speeds: string };
export type Metric = "falls" | "steady" | "shoves" | "speed";
/** Weights follow the agreed ranking. Every score is 0 to 1, higher is better. */
export const WEIGHT: Record<Metric, number> = { falls: 0.4, steady: 0.3, shoves: 0.2, speed: 0.1 };
export const NAME: Record<Metric, string> = { falls: "Staying up on rough ground", steady: "Smooth, steady body", shoves: "Surviving shoves", speed: "Following the speed command" };

const mean = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const clamp = (x: number) => Math.min(1, Math.max(0, x));

export function score(runs: Run[]): Record<Metric, number> {
  const calm = runs.filter((r) => !r.shoved);
  const shoved = runs.filter((r) => r.shoved);
  const walked = calm.filter((r) => r.stats.n > 0);
  // wobble: how much the torso bobs and leans. A stand-in for energy, which the simulator does not report.
  const wobble = walked.map((r) => {
    const { n, h, h2, tilt } = r.stats;
    return Math.sqrt(Math.max(0, h2 / n - (h / n) ** 2)) / 0.05 + tilt / n / 0.1;
  });
  return {
    falls: mean(calm.map((r) => (r.fell ? 0 : 1))),
    steady: walked.length ? clamp(1 - mean(wobble) / 2) : 0,
    shoves: mean(shoved.map((r) => (r.fell ? 0 : 1))),
    speed: mean(walked.map((r) => clamp(1 - Math.abs(r.stats.vx / r.stats.n - r.speed) / Math.max(0.1, r.speed)))),
  };
}

export const total = (s: Record<Metric, number>) => (Object.keys(WEIGHT) as Metric[]).reduce((t, k) => t + WEIGHT[k] * s[k], 0);

function fix(metric: Metric, h: Habits | null): string {
  if (metric === "falls")
    return h?.terrain === "no"
      ? "Train on rough ground: stairs, slopes and uneven heights, with a curriculum that gets harder as the robot succeeds."
      : "Give more training time to the ground types it fell on, raise the hardest terrain level, and randomise friction.";
  if (metric === "steady") return `${h?.smooth === "no" ? "Add" : "Raise the weight of"} penalties on action rate, joint torques and body tilt or bobbing. Raise them gradually so it does not learn to stand still.`;
  if (metric === "shoves") return h?.pushes === "no" ? "Add random pushes during training, starting gently and growing stronger." : "Make training pushes stronger and more frequent, and randomise body mass.";
  return h?.speeds === "no" ? "Sample a new target speed during training instead of using one fixed speed." : "Raise the weight of the velocity tracking reward and cover the whole speed range in the commands.";
}

export type Gap = { metric: Metric; weak: number; strong: number; evidence: string; how: string };

export function coach(a: Run[], b: Run[], habits: [Habits | null, Habits | null]) {
  const scores = [score(a), score(b)];
  const diff = total(scores[0]) - total(scores[1]);
  const weaker = Math.abs(diff) < 0.02 ? null : diff > 0 ? 1 : 0;
  const gaps: Gap[] = [];
  if (weaker !== null) {
    const runs = [a, b];
    for (const metric of Object.keys(WEIGHT) as Metric[]) {
      const weak = scores[weaker][metric];
      const strong = scores[1 - weaker][metric];
      if (strong - weak < 0.05) continue;
      const shoved = metric === "shoves";
      const lost = runs[weaker].filter((r, i) => r.shoved === shoved && r.fell && !runs[1 - weaker][i].fell).map((r) => r.scenario);
      const habit = habits[weaker];
      const short = metric === "falls" && habit?.steps === "low" ? " It has also trained for fewer than 3,000 iterations, so train longer first." : "";
      gaps.push({ metric, weak, strong, evidence: (metric === "falls" || shoved) && lost.length ? `Fell where the other did not: ${lost.join(", ")}.` : "", how: fix(metric, habit) + short });
    }
  }
  return { scores, weaker, gaps };
}
