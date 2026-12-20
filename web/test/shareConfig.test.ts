import { describe, expect, it } from "vitest";
import { shareHrefFor } from "../src/shareConfig.ts";

const app = "https://me.github.io/riglab/?c=abc#/challenge";

describe("which link Copy link copies", () => {
  it("is the app's own address when no preview worker is configured", () => {
    expect(shareHrefFor("", "challenge", "?c=abc", app)).toBe(app);
  });
  it("is the worker's /s/<route> page when one is", () => {
    expect(shareHrefFor("https://og.example.dev", "challenge", "?c=abc&p=v1", app)).toBe("https://og.example.dev/s/challenge?c=abc&p=v1");
    expect(shareHrefFor("https://og.example.dev/", "compare", "?c=abc", app)).toBe("https://og.example.dev/s/compare?c=abc");
  });
  it("ignores an origin that is not http(s), so a typo cannot break copying", () => {
    expect(shareHrefFor("og.example.dev", "challenge", "?c=abc", app)).toBe(app);
    expect(shareHrefFor("javascript:alert(1)", "challenge", "?c=abc", app)).toBe(app);
  });
});
