import { describe, expect, it } from "vitest";
import { DEFAULT_CHALLENGE, PRESETS, cleanChallenge } from "../src/challenge.ts";
import { MAX_SHARE_URL, buildQuery, decodeJson, encodeJson, parseShare, queryFor } from "../src/shareLink.ts";

describe("share links", () => {
  it("round-trips every preset challenge", () => {
    for (const [name, c] of Object.entries(PRESETS)) {
      const s = parseShare(buildQuery({ challenge: c }));
      expect(s?.kind, name).toBe("challenge");
      expect(cleanChallenge(s!.raw).challenge, name).toEqual(cleanChallenge(c).challenge);
    }
  });

  it("encodes UTF-8 and uses only URL-safe characters", () => {
    const enc = encodeJson({ note: "h\u00e9llo \u2603 \u{1f9be}" });
    expect(enc).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeJson(enc)).toEqual({ note: "h\u00e9llo \u2603 \u{1f9be}" });
  });

  it("carries the policy ids and the unclamped flag", () => {
    const q = buildQuery({ challenge: DEFAULT_CHALLENGE, unclamped: true, policy: "v1-phase3", policies: ["a", "b"] });
    const s = parseShare(q)!;
    expect(s.unclamped).toBe(true);
    expect(s.policy).toBe("v1-phase3");
    expect(s.policies).toEqual(["a", "b"]);
  });

  it("drops policy ids that could smuggle anything else into a link", () => {
    expect(buildQuery({ challenge: DEFAULT_CHALLENGE, policy: "a&b=<script>" })).not.toContain("script");
    expect(parseShare("?c=" + encodeJson(DEFAULT_CHALLENGE) + "&p=../../etc")?.policy).toBeUndefined();
  });

  it("refuses damaged, empty and oversized parameters instead of throwing", () => {
    expect(parseShare("?c=!!!not-base64!!!")).toBeNull();
    expect(parseShare("?c=")).toBeNull();
    expect(parseShare("?c=" + "A".repeat(30001))).toBeNull();
    expect(parseShare("?nothing=here")).toBeNull();
  });

  it("prefers the course when a link carries both", () => {
    const course = { pieces: [] };
    const q = queryFor({ course, challenge: DEFAULT_CHALLENGE });
    expect(q.startsWith("?course=")).toBe(true);
    expect(parseShare(q)?.kind).toBe("course");
  });

  it("keeps a ground-and-policy link well under the length apps cut at", () => {
    expect(queryFor({ challenge: DEFAULT_CHALLENGE, policy: "v1-phase3" }).length).toBeLessThan(MAX_SHARE_URL / 10);
  });
});
